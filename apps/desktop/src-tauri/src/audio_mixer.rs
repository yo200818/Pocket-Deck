use crate::protocol::{
    AudioDataFlow, AudioDeviceInfo, AudioMixerStatePayload, AudioSessionInfo, MediaControlCommand,
    MediaTrackInfo,
};

#[cfg(target_os = "windows")]
mod platform {
    use std::collections::{HashMap, VecDeque};
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::{mpsc, OnceLock};
    use std::thread;

    use com_policy_config::{IPolicyConfig, PolicyConfigClient};
    use windows::core::{Interface, PWSTR};
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        DEVICE_STATE_ACTIVE, EDataFlow, IAudioSessionControl2, IAudioSessionEnumerator,
        IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume,
        MMDeviceEnumerator, eCapture, eConsole, eRender,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize, STGM_READ,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows_policy::core::PCWSTR as PolicyPCWSTR;
    use windows_policy::Win32::Media::Audio::{
        eCommunications as PolicyCommunications, eConsole as PolicyConsole,
        eMultimedia as PolicyMultimedia,
    };
    use windows_policy::Win32::System::Com::{
        CLSCTX_ALL as POLICY_CLSCTX_ALL, CoCreateInstance as policy_co_create_instance,
    };

    use super::*;
    use crate::theme_extractor::friendly_app_name;

    enum AudioCommand {
        Snapshot {
            reply: mpsc::Sender<AudioMixerStatePayload>,
        },
        SetAppVolume {
            id: Option<String>,
            pid: Option<u32>,
            volume: f32,
        },
        SetAppAudioSync {
            id: Option<String>,
            pid: Option<u32>,
            volume: Option<f32>,
            muted: Option<bool>,
            reply: mpsc::Sender<Result<bool, String>>,
        },
        SetMasterVolume {
            is_mic: bool,
            volume: f32,
        },
        SetMasterAudioSync {
            is_mic: bool,
            volume: Option<f32>,
            muted: Option<bool>,
            reply: mpsc::Sender<Result<(), String>>,
        },
        SetDefaultDevice {
            device_id: String,
            data_flow: AudioDataFlow,
            reply: mpsc::Sender<Result<(), String>>,
        },
        MediaControl {
            command: MediaControlCommand,
            reply: mpsc::Sender<Result<String, String>>,
        },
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

    fn worker_tx() -> &'static mpsc::Sender<AudioCommand> {
        static WORKER_TX: OnceLock<mpsc::Sender<AudioCommand>> = OnceLock::new();
        WORKER_TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<AudioCommand>();
            thread::Builder::new()
                .name("PocketDeckAudioWorker".to_string())
                .spawn(move || audio_worker_loop(rx))
                .expect("failed to spawn PocketDeck audio worker thread");
            tx
        })
    }

    fn coalescing_app_key(id: Option<&str>, pid: Option<u32>) -> String {
        if let Some(s) = id.map(str::trim).filter(|s| !s.is_empty()) {
            format!("app:{}", s.to_ascii_lowercase())
        } else {
            format!("pid:{}", pid.unwrap_or(0))
        }
    }

    fn audio_worker_loop(rx: mpsc::Receiver<AudioCommand>) {
        // Single COINIT_MULTITHREADED context shared across all Core Audio calls.
        let _com = ComGuard::init();

        let mut cached_enumerator: Option<IMMDeviceEnumerator> =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.ok();
        let mut cached_policy: Option<IPolicyConfig> =
            unsafe { policy_co_create_instance(&PolicyConfigClient, None, POLICY_CLSCTX_ALL) }.ok();

        let ensure_enumerator = |slot: &mut Option<IMMDeviceEnumerator>| -> Result<IMMDeviceEnumerator, String> {
            if let Some(e) = slot.as_ref() {
                return Ok(e.clone());
            }
            let e: IMMDeviceEnumerator =
                unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.map_err(
                    |err| {
                        let msg = format!(
                            "Core Audio enumerator failed (HRESULT 0x{:08X}): {err}",
                            err.code().0 as u32
                        );
                        crate::actions::append_log("audio_mixer", &msg);
                        msg
                    },
                )?;
            *slot = Some(e.clone());
            Ok(e)
        };

        let ensure_policy = |slot: &mut Option<IPolicyConfig>| -> Result<IPolicyConfig, String> {
            if let Some(p) = slot.as_ref() {
                return Ok(p.clone());
            }
            let p: IPolicyConfig = unsafe {
                policy_co_create_instance(&PolicyConfigClient, None, POLICY_CLSCTX_ALL)
            }
            .map_err(|err| {
                let msg = format!(
                    "IPolicyConfig CoCreateInstance failed (HRESULT 0x{:08X}): {err}",
                    err.code().0 as u32
                );
                crate::actions::append_log("audio_mixer", &msg);
                msg
            })?;
            *slot = Some(p.clone());
            Ok(p)
        };

        while let Ok(first) = rx.recv() {
            // Drain any pending commands and coalesce rapid volume updates so only
            // the latest volume value per app/device is applied.
            let mut batch: VecDeque<AudioCommand> = VecDeque::new();
            let mut pending_app_vols: HashMap<String, (Option<String>, Option<u32>, f32)> =
                HashMap::new();
            let mut pending_master_vols: HashMap<bool, f32> = HashMap::new();

            let mut push_cmd = |cmd: AudioCommand| match cmd {
                AudioCommand::SetAppVolume { id, pid, volume } => {
                    let key = coalescing_app_key(id.as_deref(), pid);
                    pending_app_vols.insert(key, (id, pid, volume));
                }
                AudioCommand::SetMasterVolume { is_mic, volume } => {
                    pending_master_vols.insert(is_mic, volume);
                }
                other => batch.push_back(other),
            };

            push_cmd(first);
            while let Ok(extra) = rx.try_recv() {
                push_cmd(extra);
            }

            // Apply coalesced master volume updates first (fast, non-blocking).
            for (is_mic, volume) in pending_master_vols {
                if let Ok(enumerator) = ensure_enumerator(&mut cached_enumerator) {
                    if let Err(err) = set_master_audio_impl(&enumerator, is_mic, Some(volume), None) {
                        eprintln!("[audio_mixer] SetMasterVolume failed: {err}");
                        crate::actions::append_log(
                            "audio_mixer",
                            &format!("SetMasterVolume failed: {err}"),
                        );
                        cached_enumerator = None;
                    }
                }
            }

            // Apply coalesced per-app volume updates (fast, non-blocking).
            for (_key, (id, pid, volume)) in pending_app_vols {
                if let Ok(enumerator) = ensure_enumerator(&mut cached_enumerator) {
                    if let Err(err) =
                        set_app_audio_impl(&enumerator, id.as_deref(), pid, Some(volume), None)
                    {
                        eprintln!("[audio_mixer] SetAppVolume failed: {err}");
                        crate::actions::append_log(
                            "audio_mixer",
                            &format!("SetAppVolume failed: {err}"),
                        );
                        cached_enumerator = None;
                    }
                }
            }

            // Execute remaining ordered operations.
            while let Some(cmd) = batch.pop_front() {
                match cmd {
                    AudioCommand::Snapshot { reply } => {
                        let snap = match ensure_enumerator(&mut cached_enumerator) {
                            Ok(enumerator) => snapshot_mixer_state_impl(&enumerator),
                            Err(_) => AudioMixerStatePayload {
                                media: read_smtc_now_playing(),
                                ..Default::default()
                            },
                        };
                        let _ = reply.send(snap);
                    }
                    AudioCommand::SetAppAudioSync {
                        id,
                        pid,
                        volume,
                        muted,
                        reply,
                    } => {
                        let res = ensure_enumerator(&mut cached_enumerator)
                            .and_then(|e| set_app_audio_impl(&e, id.as_deref(), pid, volume, muted));
                        if let Err(ref err) = res {
                            crate::actions::append_log(
                                "audio_mixer",
                                &format!("SetAppAudioSync failed: {err}"),
                            );
                            cached_enumerator = None;
                        }
                        let _ = reply.send(res);
                    }
                    AudioCommand::SetMasterAudioSync {
                        is_mic,
                        volume,
                        muted,
                        reply,
                    } => {
                        let res = ensure_enumerator(&mut cached_enumerator)
                            .and_then(|e| set_master_audio_impl(&e, is_mic, volume, muted));
                        if let Err(ref err) = res {
                            crate::actions::append_log(
                                "audio_mixer",
                                &format!("SetMasterAudioSync failed: {err}"),
                            );
                            cached_enumerator = None;
                        }
                        let _ = reply.send(res);
                    }
                    AudioCommand::SetDefaultDevice {
                        device_id,
                        data_flow,
                        reply,
                    } => {
                        let res = (|| {
                            let enumerator = ensure_enumerator(&mut cached_enumerator)?;
                            let policy = ensure_policy(&mut cached_policy)?;
                            set_default_audio_device_impl(
                                &enumerator,
                                &policy,
                                &device_id,
                                data_flow,
                            )
                        })();
                        if let Err(ref err) = res {
                            eprintln!("[audio_mixer] SetDefaultAudioDevice failed: {err}");
                            crate::actions::append_log(
                                "audio_mixer",
                                &format!("SetDefaultAudioDevice failed: {err}"),
                            );
                            cached_policy = None;
                        }
                        let _ = reply.send(res);
                    }
                    AudioCommand::MediaControl { command, reply } => {
                        let _ = reply.send(send_media_control_impl(command));
                    }
                    AudioCommand::SetAppVolume { .. } | AudioCommand::SetMasterVolume { .. } => {}
                }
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
                PWSTR(buf.as_mut_ptr()),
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

    /// Reads the exact null-terminated UTF-16 `IMMDevice::GetId()` buffer without
    /// round-tripping through UTF-8.
    fn read_device_id_wide(device: &IMMDevice) -> Option<(String, Vec<u16>)> {
        unsafe {
            let pwstr: PWSTR = device.GetId().ok()?;
            if pwstr.is_null() {
                return None;
            }
            let mut len = 0usize;
            while *pwstr.0.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(pwstr.0, len);
            let mut wide = Vec::with_capacity(len + 1);
            wide.extend_from_slice(slice);
            wide.push(0);
            let string_id = String::from_utf16_lossy(slice);
            CoTaskMemFree(Some(pwstr.0 as *const c_void));
            if string_id.is_empty() {
                None
            } else {
                Some((string_id, wide))
            }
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

            devices.sort_by_key(|a| a.name.to_ascii_lowercase());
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

    fn snapshot_mixer_state_impl(enumerator: &IMMDeviceEnumerator) -> AudioMixerStatePayload {
        let media = read_smtc_now_playing();
        let (master_volume, master_muted) = read_endpoint_volume(enumerator, false);
        let (mic_volume, mic_muted) = read_endpoint_volume(enumerator, true);
        let output_devices = enumerate_audio_devices(enumerator, eRender);
        let input_devices = enumerate_audio_devices(enumerator, eCapture);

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
        sessions.sort_by_key(|a| a.name.to_ascii_lowercase());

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

    fn set_app_audio_impl(
        enumerator: &IMMDeviceEnumerator,
        id: Option<&str>,
        pid_filter: Option<u32>,
        volume: Option<f32>,
        muted: Option<bool>,
    ) -> Result<bool, String> {
        let target_id = id.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
        if target_id.is_none() && pid_filter.is_none() {
            return Err("Either app id or pid is required".to_string());
        }

        unsafe {
            let device = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|err| format!("No default output device (0x{:08X}): {err}", err.code().0 as u32))?;
            let mgr: IAudioSessionManager2 = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|err| format!("IAudioSessionManager2 unavailable (0x{:08X}): {err}", err.code().0 as u32))?;
            let list: IAudioSessionEnumerator = mgr
                .GetSessionEnumerator()
                .map_err(|err| format!("Session enumerator failed (0x{:08X}): {err}", err.code().0 as u32))?;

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

    fn set_master_audio_impl(
        enumerator: &IMMDeviceEnumerator,
        is_mic: bool,
        volume: Option<f32>,
        muted: Option<bool>,
    ) -> Result<(), String> {
        let flow = if is_mic { eCapture } else { eRender };
        unsafe {
            let device = enumerator
                .GetDefaultAudioEndpoint(flow, eConsole)
                .map_err(|err| format!("Default audio endpoint unavailable (0x{:08X}): {err}", err.code().0 as u32))?;
            let vol: IAudioEndpointVolume = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|err| format!("IAudioEndpointVolume unavailable (0x{:08X}): {err}", err.code().0 as u32))?;
            if let Some(v) = volume {
                vol.SetMasterVolumeLevelScalar(v.clamp(0.0, 1.0), std::ptr::null())
                    .map_err(|err| format!("SetMasterVolumeLevelScalar failed (0x{:08X}): {err}", err.code().0 as u32))?;
            }
            if let Some(m) = muted {
                vol.SetMute(m, std::ptr::null())
                    .map_err(|err| format!("SetMute failed (0x{:08X}): {err}", err.code().0 as u32))?;
            }
            Ok(())
        }
    }

    fn set_default_audio_device_impl(
        enumerator: &IMMDeviceEnumerator,
        policy: &IPolicyConfig,
        device_id: &str,
        data_flow: AudioDataFlow,
    ) -> Result<(), String> {
        let trimmed_id = device_id.trim();
        if trimmed_id.is_empty() {
            return Err("Device id cannot be empty".to_string());
        }
        let flow = match data_flow {
            AudioDataFlow::Render => eRender,
            AudioDataFlow::Capture => eCapture,
        };

        // Allowlist check + grab the EXACT IMMDevice::GetId() wide string verbatim.
        let exact_id_wide: Vec<u16> = unsafe {
            let collection = enumerator
                .EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)
                .map_err(|err| {
                    format!(
                        "EnumAudioEndpoints failed (HRESULT 0x{:08X}): {err}",
                        err.code().0 as u32
                    )
                })?;
            let count = collection.GetCount().unwrap_or(0);
            let mut matched_wide: Option<Vec<u16>> = None;
            for idx in 0..count {
                let Ok(device) = collection.Item(idx) else {
                    continue;
                };
                if let Some((str_id, wide)) = read_device_id_wide(&device) {
                    if str_id == trimmed_id {
                        matched_wide = Some(wide);
                        break;
                    }
                }
            }
            matched_wide.ok_or_else(|| {
                format!(
                    "Selected audio device is not active or does not match requested flow ({data_flow:?})"
                )
            })?
        };

        let id_pcwstr = PolicyPCWSTR::from_raw(exact_id_wide.as_ptr());
        let roles = [
            ("eConsole", PolicyConsole),
            ("eMultimedia", PolicyMultimedia),
            ("eCommunications", PolicyCommunications),
        ];

        let mut errors: Vec<String> = Vec::new();
        for (role_name, role) in roles {
            if let Err(err) = unsafe { policy.SetDefaultEndpoint(id_pcwstr, role) } {
                let hr = err.code().0 as u32;
                let detail = format!("{role_name}: HRESULT 0x{hr:08X} ({err})");
                eprintln!("[audio_mixer] SetDefaultEndpoint failed for {detail}");
                crate::actions::append_log(
                    "audio_mixer",
                    &format!("SetDefaultEndpoint failed for {detail}"),
                );
                errors.push(detail);
            }
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(format!("SetDefaultEndpoint failed — {}", errors.join("; ")))
        }
    }

    fn send_media_control_impl(command: MediaControlCommand) -> Result<String, String> {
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

        let ctrl = match command {
            MediaControlCommand::PlayPause => crate::config::SystemControlKind::MediaPlayPause,
            MediaControlCommand::Next => crate::config::SystemControlKind::MediaNext,
            MediaControlCommand::Prev => crate::config::SystemControlKind::MediaPrev,
            MediaControlCommand::Stop => crate::config::SystemControlKind::MediaStop,
        };
        crate::actions::send_system_control_sync(ctrl)
    }

    pub fn snapshot_mixer_state() -> AudioMixerStatePayload {
        let (reply, rx) = mpsc::channel();
        if worker_tx().send(AudioCommand::Snapshot { reply }).is_err() {
            return AudioMixerStatePayload::default();
        }
        rx.recv().unwrap_or_default()
    }

    pub fn enqueue_app_volume(id: Option<String>, pid: Option<u32>, volume: f32) {
        let _ = worker_tx().send(AudioCommand::SetAppVolume {
            id,
            pid,
            volume: volume.clamp(0.0, 1.0),
        });
    }

    pub fn set_app_audio(
        id: Option<&str>,
        pid_filter: Option<u32>,
        volume: Option<f32>,
        muted: Option<bool>,
    ) -> Result<bool, String> {
        let (reply, rx) = mpsc::channel();
        worker_tx()
            .send(AudioCommand::SetAppAudioSync {
                id: id.map(str::to_string),
                pid: pid_filter,
                volume,
                muted,
                reply,
            })
            .map_err(|_| "Audio worker thread unavailable".to_string())?;
        rx.recv()
            .map_err(|_| "Audio worker thread dropped reply".to_string())?
    }

    pub fn enqueue_master_volume(is_mic: bool, volume: f32) {
        let _ = worker_tx().send(AudioCommand::SetMasterVolume {
            is_mic,
            volume: volume.clamp(0.0, 1.0),
        });
    }

    pub fn set_master_audio(
        is_mic: bool,
        volume: Option<f32>,
        muted: Option<bool>,
    ) -> Result<(), String> {
        let (reply, rx) = mpsc::channel();
        worker_tx()
            .send(AudioCommand::SetMasterAudioSync {
                is_mic,
                volume,
                muted,
                reply,
            })
            .map_err(|_| "Audio worker thread unavailable".to_string())?;
        rx.recv()
            .map_err(|_| "Audio worker thread dropped reply".to_string())?
    }

    pub fn set_default_audio_device(
        device_id: &str,
        data_flow: AudioDataFlow,
    ) -> Result<(), String> {
        let (reply, rx) = mpsc::channel();
        worker_tx()
            .send(AudioCommand::SetDefaultDevice {
                device_id: device_id.to_string(),
                data_flow,
                reply,
            })
            .map_err(|_| "Audio worker thread unavailable".to_string())?;
        rx.recv()
            .map_err(|_| "Audio worker thread dropped reply".to_string())?
    }

    pub fn send_media_control(command: MediaControlCommand) -> Result<String, String> {
        let (reply, rx) = mpsc::channel();
        worker_tx()
            .send(AudioCommand::MediaControl { command, reply })
            .map_err(|_| "Audio worker thread unavailable".to_string())?;
        rx.recv()
            .map_err(|_| "Audio worker thread dropped reply".to_string())?
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::*;

    pub fn snapshot_mixer_state() -> AudioMixerStatePayload {
        AudioMixerStatePayload::default()
    }

    pub fn enqueue_app_volume(_id: Option<String>, _pid: Option<u32>, _volume: f32) {}

    pub fn set_app_audio(
        _id: Option<&str>,
        _pid_filter: Option<u32>,
        _volume: Option<f32>,
        _muted: Option<bool>,
    ) -> Result<bool, String> {
        Err("Per-app audio mixer is only supported on Windows".to_string())
    }

    pub fn enqueue_master_volume(_is_mic: bool, _volume: f32) {}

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

pub fn enqueue_app_volume(id: Option<String>, pid: Option<u32>, volume: f32) {
    platform::enqueue_app_volume(id, pid, volume);
}

pub fn set_app_audio(
    id: Option<&str>,
    pid: Option<u32>,
    volume: Option<f32>,
    muted: Option<bool>,
) -> Result<bool, String> {
    platform::set_app_audio(id, pid, volume, muted)
}

pub fn enqueue_master_volume(is_mic: bool, volume: f32) {
    platform::enqueue_master_volume(is_mic, volume);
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
