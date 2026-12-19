use crate::protocol::{AudioMixerStatePayload, AudioSessionInfo, MediaControlCommand, MediaTrackInfo};

#[cfg(target_os = "windows")]
mod platform {
    use std::collections::HashMap;
    use std::path::Path;

    use windows::core::Interface;
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, eRender, IAudioSessionControl2, IAudioSessionEnumerator,
        IAudioSessionManager2, IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use super::*;
    use crate::theme_extractor::friendly_app_name;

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

pub fn send_media_control(command: MediaControlCommand) -> Result<String, String> {
    platform::send_media_control(command)
}
