use std::time::Instant;

use sysinfo::{Disks, Networks, System};

use crate::protocol::SystemTelemetryPayload;

pub struct TelemetryCollector {
    sys: System,
    disks: Disks,
    networks: Networks,
    last_sample_at: Option<Instant>,
    #[cfg(target_os = "windows")]
    gpu_monitor: Option<WindowsGpuMonitor>,
}

impl TelemetryCollector {
    pub fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_memory();
        sys.refresh_cpu_usage();
        let disks = Disks::new_with_refreshed_list();
        let networks = Networks::new_with_refreshed_list();
        Self {
            sys,
            disks,
            networks,
            last_sample_at: Some(Instant::now()),
            #[cfg(target_os = "windows")]
            gpu_monitor: WindowsGpuMonitor::try_new(),
        }
    }

    pub fn sample(&mut self) -> SystemTelemetryPayload {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_memory();
        self.disks.refresh(true);
        self.networks.refresh(true);

        let now = Instant::now();
        let elapsed_secs = self
            .last_sample_at
            .map(|prev| now.duration_since(prev).as_secs_f64())
            .unwrap_or(1.5)
            .max(0.25);
        self.last_sample_at = Some(now);

        let cpu_percent = self.sys.global_cpu_usage().clamp(0.0, 100.0);

        let total_mem = self.sys.total_memory() as f64;
        let used_mem = self.sys.used_memory() as f64;
        const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
        let ram_total_gb = (total_mem / GIB) as f32;
        let ram_used_gb = (used_mem / GIB) as f32;
        let ram_percent = if total_mem > 0.0 {
            ((used_mem / total_mem) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };

        // Pick the system/largest disk utilization percentage.
        let mut total_disk = 0_u64;
        let mut avail_disk = 0_u64;
        for d in self.disks.list() {
            total_disk = total_disk.saturating_add(d.total_space());
            avail_disk = avail_disk.saturating_add(d.available_space());
        }
        let disk_percent = if total_disk > 0 {
            let used = total_disk.saturating_sub(avail_disk) as f64;
            ((used / total_disk as f64) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };

        let mut rx_bytes = 0_u64;
        let mut tx_bytes = 0_u64;
        for data in self.networks.list().values() {
            rx_bytes = rx_bytes.saturating_add(data.received());
            tx_bytes = tx_bytes.saturating_add(data.transmitted());
        }
        let network_down_kbps = ((rx_bytes as f64) / 1024.0 / elapsed_secs) as f32;
        let network_up_kbps = ((tx_bytes as f64) / 1024.0 / elapsed_secs) as f32;

        #[cfg(target_os = "windows")]
        let gpu_percent = self.gpu_monitor.as_mut().and_then(|m| m.sample());
        #[cfg(not(target_os = "windows"))]
        let gpu_percent = None;

        let uptime_seconds = System::uptime();

        SystemTelemetryPayload {
            cpu_percent: (cpu_percent * 10.0).round() / 10.0,
            ram_used_gb: (ram_used_gb * 10.0).round() / 10.0,
            ram_total_gb: (ram_total_gb * 10.0).round() / 10.0,
            ram_percent: (ram_percent * 10.0).round() / 10.0,
            gpu_percent: gpu_percent.map(|g| (g * 10.0).round() / 10.0),
            disk_percent: (disk_percent * 10.0).round() / 10.0,
            network_up_kbps: (network_up_kbps * 10.0).round() / 10.0,
            network_down_kbps: (network_down_kbps * 10.0).round() / 10.0,
            uptime_seconds,
        }
    }
}

#[cfg(target_os = "windows")]
struct WindowsGpuMonitor {
    query: windows::Win32::System::Performance::PDH_HQUERY,
    counter: windows::Win32::System::Performance::PDH_HCOUNTER,
    primed: bool,
}

#[cfg(target_os = "windows")]
// Safety: PDH query/counter handles are only accessed through &mut self.
unsafe impl Send for WindowsGpuMonitor {}

#[cfg(target_os = "windows")]
impl WindowsGpuMonitor {
    fn try_new() -> Option<Self> {
        use windows::core::w;
        use windows::Win32::System::Performance::{
            PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhOpenQueryW,
        };

        unsafe {
            let mut query = windows::Win32::System::Performance::PDH_HQUERY::default();
            if PdhOpenQueryW(None, 0, &mut query) != 0 {
                return None;
            }
            let mut counter = windows::Win32::System::Performance::PDH_HCOUNTER::default();
            let path = w!(r"\GPU Engine(*engtype_3D)\Utilization Percentage");
            if PdhAddEnglishCounterW(query, path, 0, &mut counter) != 0 {
                let _ = PdhCloseQuery(query);
                return None;
            }
            let primed = PdhCollectQueryData(query) == 0;
            Some(Self {
                query,
                counter,
                primed,
            })
        }
    }

    fn sample(&mut self) -> Option<f32> {
        use windows::Win32::System::Performance::{
            PdhCollectQueryData, PdhGetFormattedCounterArrayW, PDH_FMT_COUNTERVALUE_ITEM_W,
            PDH_FMT_DOUBLE,
        };

        unsafe {
            if PdhCollectQueryData(self.query) != 0 {
                return None;
            }
            if !self.primed {
                self.primed = true;
                return None;
            }

            let mut buf_size: u32 = 0;
            let mut item_count: u32 = 0;
            let _ = PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut buf_size,
                &mut item_count,
                None,
            );
            if buf_size == 0 || item_count == 0 {
                return None;
            }
            let item_size = std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            let cap = (buf_size as usize).div_ceil(item_size) + 1;
            let mut items: Vec<PDH_FMT_COUNTERVALUE_ITEM_W> = vec![std::mem::zeroed(); cap];
            buf_size = (items.len() * item_size) as u32;
            let status = PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut buf_size,
                &mut item_count,
                Some(items.as_mut_ptr()),
            );
            if status != 0 {
                return None;
            }
            let mut total = 0.0_f64;
            for item in items.iter().take(item_count as usize) {
                let val = item.FmtValue.Anonymous.doubleValue;
                if val.is_finite() && val >= 0.0 {
                    total += val;
                }
            }
            Some(total.clamp(0.0, 100.0) as f32)
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsGpuMonitor {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::System::Performance::PdhCloseQuery(self.query);
        }
    }
}
