use crate::protocol::MicLevelPayload;

/// Smooths raw microphone peak readings with fast attack and smooth release
/// so the reactive mic logo pulses organically without jitter.
pub struct MicLevelSmoother {
    level: f32,
    peak: f32,
    attack: f32,
    release: f32,
    speaking_threshold: f32,
}

impl Default for MicLevelSmoother {
    fn default() -> Self {
        Self {
            level: 0.0,
            peak: 0.0,
            attack: 0.58,
            release: 0.22,
            speaking_threshold: 0.055,
        }
    }
}

impl MicLevelSmoother {
    pub fn update(&mut self, raw_peak: f32, muted: bool, device_name: Option<String>) -> MicLevelPayload {
        if muted {
            self.level = 0.0;
            self.peak = 0.0;
            return MicLevelPayload {
                level: 0.0,
                peak: 0.0,
                muted: true,
                speaking: false,
                device_name,
            };
        }

        let clamped = if raw_peak.is_finite() {
            raw_peak.clamp(0.0, 1.0)
        } else {
            0.0
        };
        // Slight perceptual curve so normal speech reads comfortably.
        let shaped = clamped.powf(0.62).clamp(0.0, 1.0);
        let coeff = if shaped > self.level {
            self.attack
        } else {
            self.release
        };
        self.level += (shaped - self.level) * coeff;
        if shaped >= self.peak {
            self.peak = shaped;
        } else {
            self.peak *= 0.90;
        }
        let speaking = self.level >= self.speaking_threshold;
        MicLevelPayload {
            level: (self.level * 1000.0).round() / 1000.0,
            peak: (self.peak * 1000.0).round() / 1000.0,
            muted: false,
            speaking,
            device_name,
        }
    }
}

/// Reads the live default capture device peak meter value via Windows Core Audio
/// `IAudioMeterInformation` (zero audio recording, ~0% CPU overhead).
#[cfg(target_os = "windows")]
pub fn read_default_mic_raw_peak() -> (f32, bool, Option<String>) {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Media::Audio::Endpoints::{IAudioEndpointVolume, IAudioMeterInformation};
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, IMMDeviceEnumerator, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
        STGM_READ,
    };

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let need_uninit = hr.0 == 0 || hr.0 == 1;

        let result = (|| {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let device = enumerator.GetDefaultAudioEndpoint(eCapture, eConsole).ok()?;
            let name = device
                .OpenPropertyStore(STGM_READ)
                .ok()
                .and_then(|st| st.GetValue(&PKEY_Device_FriendlyName).ok())
                .map(|p| p.to_string().trim().to_string())
                .filter(|s| !s.is_empty());

            let muted = device
                .Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)
                .ok()
                .and_then(|ep| ep.GetMute().ok())
                .map(|b| b.as_bool())
                .unwrap_or(false);

            if muted {
                return Some((0.0_f32, true, name));
            }

            let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None).ok()?;
            let peak = meter.GetPeakValue().unwrap_or(0.0).clamp(0.0, 1.0);
            Some((peak, false, name))
        })();

        if need_uninit {
            CoUninitialize();
        }
        result.unwrap_or((0.0, false, None))
    }
}

#[cfg(not(target_os = "windows"))]
pub fn read_default_mic_raw_peak() -> (f32, bool, Option<String>) {
    (0.0, false, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoother_zeroes_on_mute_and_responds_to_voice() {
        let mut s = MicLevelSmoother::default();
        let active = s.update(0.4, false, Some("USB Mic".to_string()));
        assert!(active.level > 0.15);
        assert!(active.speaking);
        assert!(!active.muted);

        let muted = s.update(0.9, true, Some("USB Mic".to_string()));
        assert_eq!(muted.level, 0.0);
        assert_eq!(muted.peak, 0.0);
        assert!(muted.muted);
        assert!(!muted.speaking);
    }
}
