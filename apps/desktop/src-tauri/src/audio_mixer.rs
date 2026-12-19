use crate::protocol::{
    AudioDataFlow, AudioDeviceInfo, AudioMixerStatePayload, AudioSessionInfo, MediaControlCommand,
    MediaTrackInfo,
};

#[cfg(target_os = "windows")]
mod platform {
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::path::Path;

    use windows::core::{GUID, HRESULT, Interface, PCWSTR, PWSTR};
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        DEVICE_STATE_ACTIVE, EDataFlow, ERole, IAudioSessionControl2, IAudioSessionEnumerator,
        IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume,
        MMDeviceEnumerator, eCapture, eCommunications, eConsole, eMultimedia, eRender,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize, STGM_READ,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };

    use super::*;
    use crate::theme_extractor::friendly_app_name;

    const CLSID_POLICY_CONFIG_CLIENT: GUID =
        GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
    const IID_IPOLICY_CONFIG: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);

    #[repr(C)]
    struct IPolicyConfigVtbl {
        base__: windows::core::IUnknown_Vtbl,
        _get_mix_format: usize,
        _get_device_format: usize,
        _reset_device_format: usize,
        _set_device_format: usize,
        _get_processing_period: usize,
        _set_processing_period: usize,
        _get_share_mode: usize,
        _set_share_mode: usize,
        _get_property_value: usize,
        _set_property_value: usize,
        set_default_endpoint:
            unsafe extern "system" fn(this: *mut c_void, wsz_device_id: PCWSTR, role: ERole) -> HRESULT,
        _set_endpoint_visibility: usize,
    }

    struct ComGuard(bool);

    impl ComGuard {
        fn init() -> Self {
            unsafe {
                let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                // S_OK (0) or S_FALSE (1) require balanced CoUninitialize.
                Self(hr.0 == 0 || hr.0 == 1)
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn exe_name_for_pid(pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = vec![0_u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(handle);
            if ok.is_err() || len == 0 {
                return None;
            }
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            Path::new(&full)
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
        }
    }

    fn read_endpoint_volume(enumerator: &IMMDeviceEnumerator, is_mic: bool) -> (f32, bool) {
        let flow = if is_mic { eCapture } else { eRender };
        unsafe {
            let Ok(device) = enumerator.GetDefaultAudioEndpoint(flow, eConsole) else {
                return (1.0, false);
            };
            let Ok(vol) = device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) else {
                return (1.0, false);
            };
            let level = vol.GetMasterVolumeLevelScalar().unwrap_or(1.0).clamp(0.0, 1.0);
            let muted = vol.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            ((level * 100.0).round() / 100.0, muted)
        }
    }

    fn read_device_id(device: &IMMDevice) -> Option<String> {
        unsafe {
            let pwstr: PWSTR = device.GetId().ok()?;
            if pwstr.is_null() {
                return None;
            }
            let id = pwstr.to_string().ok();
            CoTaskMemFree(Some(pwstr.0 as *const c_void));
            id.filter(|s| !s.is_empty())
        }
    }

    fn read_device_friendly_name(device: &IMMDevice) -> Option<String> {
        unsafe {
            let store = device.OpenPropertyStore(STGM_READ).ok()?;
            let prop = store.GetValue(&PKEY_Device_FriendlyName).ok()?;
            let name = prop.to_string();
            let trimmed = name.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
    }

    fn enumerate_audio_devices(
        enumerator: &IMMDeviceEnumerator,
        flow: EDataFlow,
    ) -> Vec<AudioDeviceInfo> {
        unsafe {
            let default_id = enumerator
                .GetDefaultAudioEndpoint(flow, eConsole)
                .ok()
                .and_then(|dev| read_device_id(&dev));

            let Ok(collection) = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) else {
                return Vec::new();
            };
            let count = collection.GetCount().unwrap_or(0);
            let mut devices = Vec::with_capacity(count as usize);

            for idx in 0..count {
                let Ok(device) = collection.Item(idx) else {
                    continue;
                };
                let Some(id) = read_device_id(&device) else {
                    continue;
                };
                let name = read_device_friendly_name(&device)
                    .unwrap_or_else(|| format!("Audio Device {}", idx + 1));
                let is_default = default_id.as_deref() == Some(id.as_str());
                devices.push(AudioDeviceInfo {
                    id,
                    name,
                    is_default,
                });
            }

            devices.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
            devices
        }
    }

    fn read_smtc_now_playing() -> Option<MediaTrackInfo> {
        let mgr = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .ok()?
            .join()
            .ok()?;
        let session = mgr.GetCurrentSession().ok()?;
        let props = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
        let title = props.Title().ok()?.to_string();
        let artist = props.Artist().ok().map(|s| s.to_string()).unwrap_or_default();
        if title.trim().is_empty() && artist.trim().is_empty() {
            return None;
        }
        let album = props
            .AlbumTitle()
            .ok()
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());
        let app_name = session
            .SourceAppUserModelId()
            .ok()
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());
        let is_playing = session
            .GetPlaybackInfo()
            .ok()
            .and_then(|info| info.PlaybackStatus().ok())
            .is_some_and(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing);

        Some(MediaTrackInfo {
            title,
            artist,
            album,
            app_name,
            is_playing,
        })
    }

    pub fn snapshot_mixer_state() -> AudioMixerStatePayload {
        let _com = ComGuard::init();
        let media = read_smtc_now_playing();

        let enumerator: IMMDeviceEnumerator =
            match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
                Ok(e) => e,
                Err(_) => {
                    return AudioMixerStatePayload {
                        media,
                        ..Default::default()
                    };
                }
            };

        let (master_volume, master_muted) = read_endpoint_volume(&enumerator, false);
        let (mic_volume, mic_muted) = read_endpoint_volume(&enumerator, true);
        let output_devices = enumerate_audio_devices(&enumerator, eRender);
        let input_devices = enumerate_audio_devices(&enumerator, eCapture);

        let mut sessions_by_exe: HashMap<String, AudioSessionInfo> = HashMap::new();

        unsafe {
            if let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) {
                if let Ok(mgr) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) {
                    if let Ok(list) = mgr.GetSessionEnumerator() {
                        let count = list.GetCount().unwrap_or(0);
                        for idx in 0..count {
                            let Ok(ctrl) = list.GetSession(idx) else {
                                continue;
                            };
                            let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                                continue;
                            };
                            // Skip system sounds pseudo-session (S_OK == 0).
                            if ctrl2.IsSystemSoundsSession().0 == 0 {
                                continue;
                            }
                            let pid = ctrl2.GetProcessId().unwrap_or(0);
                            if pid == 0 {
                                continue;
                            }
                            let Some(exe_name) = exe_name_for_pid(pid) else {
                                continue;
                            };
                            let Ok(simple) = ctrl.cast::<ISimpleAudioVolume>() else {
                                continue;
                            };
                            let volume =
                                (simple.GetMasterVolume().unwrap_or(1.0).clamp(0.0, 1.0) * 100.0)
                                    .round()
                                    / 100.0;
                            let muted = simple.GetMute().map(|b| b.as_bool()).unwrap_or(false);
                            let key = exe_name.to_ascii_lowercase();
                            let name = friendly_app_name(&exe_name);
                            sessions_by_exe
                                .entry(key.clone())
                                .and_modify(|existing| {
                                    existing.volume = existing.volume.max(volume);
                                    existing.muted = existing.muted && muted;
                                })
                                .or_insert(AudioSessionInfo {
                                    id: key,
                                    name,
                                    exe_name,
                                    pid,
                                    volume,
                                    muted,
                                });
                        }
                    }
                }
            }
        }

        let mut sessions: Vec<AudioSessionInfo> = sessions_by_exe.into_values().collect();
        sessions.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));

        AudioMixerStatePayload {
            master_volume,
            master_muted,
            mic_volume,
            mic_muted,
            sessions,
            output_devices,
            input_devices,
            media,
        }
    }

    pub fn set_app_audio(
        id: Option<&str>,
        pid_filter: Option<u32>,
        volume: Option<f32>,
        muted: Option<bool>,
    ) -> Result<bool, String> {
        let _com = ComGuard::init();
        let target_id = id.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
        if target_id.is_none() && pid_filter.is_none() {
            return Err("Either app id or pid is required".to_string());
        }

        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|err| format!("Core Audio enumerator failed: {err}"))?;
            let device = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|err| format!("No default output device: {err}"))?;
            let mgr: IAudioSessionManager2 = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|err| format!("IAudioSessionManager2 unavailable: {err}"))?;
            let list: IAudioSessionEnumerator = mgr
                .GetSessionEnumerator()
                .map_err(|err| format!("Session enumerator failed: {err}"))?;

            let count = list.GetCount().unwrap_or(0);
            let mut touched = false;
            for idx in 0..count {
                let Ok(ctrl) = list.GetSession(idx) else {
                    continue;
                };
                let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                    continue;
                };
                let pid = ctrl2.GetProcessId().unwrap_or(0);
                if pid == 0 {
                    continue;
                }
                let exe_lower = exe_name_for_pid(pid).map(|e| e.to_ascii_lowercase());
                let matched_id = target_id
                    .as_deref()
                    .is_some_and(|want| exe_lower.as_deref() == Some(want));
                let matched_pid = pid_filter.is_some_and(|want| pid == want);
                if !matched_id && !matched_pid {
                    continue;
                }
                if let Ok(simple) = ctrl.cast::<ISimpleAudioVolume>() {
                    if let Some(v) = volume {
                        let clamped = v.clamp(0.0, 1.0);
                        let _ = simple.SetMasterVolume(clamped, std::ptr::null());
                        touched = true;
                    }
                    if let Some(m) = muted {
                        let _ = simple.SetMute(m, std::ptr::null());
                        touched = true;
                    }
                }
            }
            Ok(touched)
        }
    }

    pub fn set_master_audio(
        is_mic: bool,
        volume: Option<f32>,
        muted: Option<bool>,
    ) -> Result<(), String> {
        let _com = ComGuard::init();
        let flow = if is_mic { eCapture } else { eRender };
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|err| format!("Core Audio enumerator failed: {err}"))?;
            let device = enumerator
                .GetDefaultAudioEndpoint(flow, eConsole)
                .map_err(|err| format!("Default audio endpoint unavailable: {err}"))?;
            let vol: IAudioEndpointVolume = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|err| format!("IAudioEndpointVolume unavailable: {err}"))?;
            if let Some(v) = volume {
                vol.SetMasterVolumeLevelScalar(v.clamp(0.0, 1.0), std::ptr::null())
                    .map_err(|err| format!("SetMasterVolumeLevelScalar failed: {err}"))?;
            }
            if let Some(m) = muted {
                vol.SetMute(m, std::ptr::null())
                    .map_err(|err| format!("SetMute failed: {err}"))?;
            }
            Ok(())
        }
    }

    pub fn set_default_audio_device(
        device_id: &str,
        data_flow: AudioDataFlow,
    ) -> Result<(), String> {
        let trimmed_id = device_id.trim();
        if trimmed_id.is_empty() {
            return Err("Device id cannot be empty".to_string());
        }
        let _com = ComGuard::init();
        let flow = match data_flow {
            AudioDataFlow::Render => eRender,
            AudioDataFlow::Capture => eCapture,
        };

        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|err| format!("Core Audio enumerator failed: {err}"))?;

            // Allowlist check: only switch to an active device enumerated for the requested flow.
            let valid_devices = enumerate_audio_devices(&enumerator, flow);
            if !valid_devices.iter().any(|d| d.id == trimmed_id) {
                return Err("Selected audio device is not active or does not match flow".to_string());
            }

            let unk: windows::core::IUnknown =
                CoCreateInstance(&CLSID_POLICY_CONFIG_CLIENT, None, CLSCTX_ALL)
                    .map_err(|err| format!("PolicyConfigClient unavailable: {err}"))?;

            let mut policy_ptr: *mut c_void = std::ptr::null_mut();
            let qi_hr = unk.query(&IID_IPOLICY_CONFIG, &mut policy_ptr);
            if qi_hr.is_err() || policy_ptr.is_null() {
                return Err(format!("IPolicyConfig QueryInterface failed: {qi_hr:?}"));
            }

            struct RawRelease(*mut c_void);
            impl Drop for RawRelease {
                fn drop(&mut self) {
                    if !self.0.is_null() {
                        unsafe {
                            let vtbl = *(self.0 as *const *const IPolicyConfigVtbl);
                            ((*vtbl).base__.Release)(self.0);
                        }
                    }
                }
            }
            let _guard = RawRelease(policy_ptr);
            let vtbl = *(policy_ptr as *const *const IPolicyConfigVtbl);

            let id_wide: Vec<u16> = trimmed_id.encode_utf16().chain(std::iter::once(0)).collect();
            let id_pcwstr = PCWSTR(id_wide.as_ptr());

            let mut last_err: Option<HRESULT> = None;
            let mut any_ok = false;
            for role in [eConsole, eMultimedia, eCommunications] {
                let hr = ((*vtbl).set_default_endpoint)(policy_ptr, id_pcwstr, role);
                if hr.is_ok() {
                    any_ok = true;
                } else {
                    last_err = Some(hr);
                }
            }

            if any_ok {
                Ok(())
            } else {
                Err(format!(
                    "SetDefaultEndpoint failed: {:?}",
                    last_err.unwrap_or(HRESULT(-1))
                ))
            }
        }
    }

    pub fn send_media_control(command: MediaControlCommand) -> Result<String, String> {
        let _com = ComGuard::init();
        let handled = (|| -> Option<bool> {
            let mgr = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
                .ok()?
                .join()
                .ok()?;
            let session = mgr.GetCurrentSession().ok()?;
            let ok = match command {
                MediaControlCommand::PlayPause => session.TryTogglePlayPauseAsync().ok()?.join().ok()?,
                MediaControlCommand::Next => session.TrySkipNextAsync().ok()?.join().ok()?,
                MediaControlCommand::Prev => session.TrySkipPreviousAsync().ok()?.join().ok()?,
                MediaControlCommand::Stop => session.TryStopAsync().ok()?.join().ok()?,
            };
            Some(ok)
        })();

        if handled == Some(true) {
            return Ok(format!("Media command {command:?} sent via SMTC"));
        }

        // Fall back to virtual media keys.
        let ctrl = match command {
            MediaControlCommand::PlayPause => crate::config::SystemControlKind::MediaPlayPause,
            MediaControlCommand::Next => crate::config::SystemControlKind::MediaNext,
            MediaControlCommand::Prev => crate::config::SystemControlKind::MediaPrev,
            MediaControlCommand::Stop => crate::config::SystemControlKind::MediaStop,
        };
        crate::actions::send_system_control_sync(ctrl)
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::*;

    pub fn snapshot_mixer_state() -> AudioMixerStatePayload {
        AudioMixerStatePayload::default()
    }

    pub fn set_app_audio(
        _id: Option<&str>,
        _pid_filter: Option<u32>,
        _volume: Option<f32>,
        _muted: Option<bool>,
    ) -> Result<bool, String> {
        Err("Per-app audio mixer is only supported on Windows".to_string())
    }

    pub fn set_master_audio(
        _is_mic: bool,
        _volume: Option<f32>,
        _muted: Option<bool>,
    ) -> Result<(), String> {
        Err("Master audio control is only supported on Windows".to_string())
    }

    pub fn set_default_audio_device(
        _device_id: &str,
        _data_flow: AudioDataFlow,
    ) -> Result<(), String> {
        Err("Switching default audio devices is only supported on Windows".to_string())
    }

    pub fn send_media_control(_command: MediaControlCommand) -> Result<String, String> {
        Err("Media controls are only supported on Windows".to_string())
    }
}

pub fn snapshot_mixer_state() -> AudioMixerStatePayload {
    platform::snapshot_mixer_state()
}

pub fn set_app_audio(
    id: Option<&str>,
    pid: Option<u32>,
    volume: Option<f32>,
    muted: Option<bool>,
) -> Result<bool, String> {
    platform::set_app_audio(id, pid, volume, muted)
}

pub fn set_master_audio(
    is_mic: bool,
    volume: Option<f32>,
    muted: Option<bool>,
) -> Result<(), String> {
    platform::set_master_audio(is_mic, volume, muted)
}

pub fn set_default_audio_device(
    device_id: &str,
    data_flow: AudioDataFlow,
) -> Result<(), String> {
    platform::set_default_audio_device(device_id, data_flow)
}

pub fn send_media_control(command: MediaControlCommand) -> Result<String, String> {
    platform::send_media_control(command)
}
