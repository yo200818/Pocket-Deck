use std::time::Instant;

use sysinfo::{Components, Disks, Networks, System};

use crate::protocol::{DiskDriveTelemetry, NetworkAdapterTelemetry, SystemTelemetryPayload};

pub struct TelemetryCollector {
    sys: System,
    disks: Disks,
    networks: Networks,
    components: Components,
    last_sample_at: Option<Instant>,
    #[cfg(target_os = "windows")]
    gpu_monitor: Option<WindowsGpuMonitor>,
}

impl TelemetryCollector {
    pub fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_memory();
        sys.refresh_cpu_usage();
        sys.refresh_cpu_frequency();
        let disks = Disks::new_with_refreshed_list();
        let networks = Networks::new_with_refreshed_list();
        let components = Components::new_with_refreshed_list();
        Self {
            sys,
            disks,
            networks,
            components,
            last_sample_at: Some(Instant::now()),
            #[cfg(target_os = "windows")]
            gpu_monitor: WindowsGpuMonitor::try_new(),
        }
    }

    pub fn sample(&mut self) -> SystemTelemetryPayload {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_cpu_frequency();
        self.sys.refresh_memory();
        self.disks.refresh(true);
        self.networks.refresh(true);
        self.components.refresh(true);

        let now = Instant::now();
        let elapsed_secs = self
            .last_sample_at
            .map(|prev| now.duration_since(prev).as_secs_f64())
            .unwrap_or(1.5)
            .max(0.25);
        self.last_sample_at = Some(now);

        let cpu_percent = self.sys.global_cpu_usage().clamp(0.0, 100.0);
        let cpu_per_core: Vec<f32> = self
            .sys
            .cpus()
            .iter()
            .map(|c| round1(c.cpu_usage().clamp(0.0, 100.0)))
            .collect();
        let cpu_clock_mhz = {
            let freqs: Vec<u64> = self
                .sys
                .cpus()
                .iter()
                .map(|c| c.frequency())
                .filter(|&f| f > 0)
                .collect();
            if freqs.is_empty() {
                None
            } else {
                Some(freqs.iter().sum::<u64>() / freqs.len() as u64)
            }
        };

        let cpu_temp_c = self
            .components
            .list()
            .iter()
            .find_map(|c| {
                let label = c.label().to_ascii_lowercase();
                if label.contains("cpu") || label.contains("core") || label.contains("package") || label.contains("tctl") {
                    c.temperature().filter(|t| t.is_finite() && *t > 0.0 && *t < 130.0)
                } else {
                    None
                }
            })
            .map(round1);

        let total_mem = self.sys.total_memory() as f64;
        let used_mem = self.sys.used_memory() as f64;
        let avail_mem = self.sys.available_memory() as f64;
        const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
        let ram_total_gb = (total_mem / GIB) as f32;
        let ram_used_gb = (used_mem / GIB) as f32;
        let ram_available_gb = (avail_mem / GIB) as f32;
        let ram_percent = if total_mem > 0.0 {
            ((used_mem / total_mem) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };

        // Per-drive space and read/write throughput.
        let mut total_disk = 0_u64;
        let mut avail_disk = 0_u64;
        let mut disk_read_bytes = 0_u64;
        let mut disk_write_bytes = 0_u64;
        let mut disk_entries = Vec::new();
        for d in self.disks.list() {
            let t = d.total_space();
            let a = d.available_space();
            let u = t.saturating_sub(a);
            total_disk = total_disk.saturating_add(t);
            avail_disk = avail_disk.saturating_add(a);
            let usage = d.usage();
            disk_read_bytes = disk_read_bytes.saturating_add(usage.read_bytes);
            disk_write_bytes = disk_write_bytes.saturating_add(usage.written_bytes);

            if t > 0 {
                let pct = ((u as f64 / t as f64) * 100.0).clamp(0.0, 100.0) as f32;
                let name = d.name().to_string_lossy().trim().to_string();
                let mount = d.mount_point().to_string_lossy().to_string();
                disk_entries.push(DiskDriveTelemetry {
                    name: if name.is_empty() { mount.clone() } else { name },
                    mount_point: mount,
                    total_gb: round1((t as f64 / GIB) as f32),
                    used_gb: round1((u as f64 / GIB) as f32),
                    free_gb: round1((a as f64 / GIB) as f32),
                    percent: round1(pct),
                });
            }
        }
        let disk_percent = if total_disk > 0 {
            let used = total_disk.saturating_sub(avail_disk) as f64;
            ((used / total_disk as f64) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };
        let disk_read_kbps = round1(((disk_read_bytes as f64) / 1024.0 / elapsed_secs) as f32);
        let disk_write_kbps = round1(((disk_write_bytes as f64) / 1024.0 / elapsed_secs) as f32);

        let mut rx_bytes = 0_u64;
        let mut tx_bytes = 0_u64;
        let mut adapters = Vec::new();
        for (name, data) in self.networks.list() {
            let rx = data.received();
            let tx = data.transmitted();
            rx_bytes = rx_bytes.saturating_add(rx);
            tx_bytes = tx_bytes.saturating_add(tx);
            let down = round1(((rx as f64) / 1024.0 / elapsed_secs) as f32);
            let up = round1(((tx as f64) / 1024.0 / elapsed_secs) as f32);
            let active = rx > 0 || tx > 0 || data.total_received() > 0 || data.total_transmitted() > 0;
            if active {
                adapters.push(NetworkAdapterTelemetry {
                    name: name.clone(),
                    up_kbps: up,
                    down_kbps: down,
                    active: rx > 0 || tx > 0,
                });
            }
        }
        adapters.sort_by(|a, b| {
            (b.down_kbps + b.up_kbps)
                .partial_cmp(&(a.down_kbps + a.up_kbps))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        adapters.truncate(8);

        let network_down_kbps = round1(((rx_bytes as f64) / 1024.0 / elapsed_secs) as f32);
        let network_up_kbps = round1(((tx_bytes as f64) / 1024.0 / elapsed_secs) as f32);

        #[cfg(target_os = "windows")]
        let gpu_stats = self
            .gpu_monitor
            .as_mut()
            .map(|m| m.sample())
            .unwrap_or_default();
        #[cfg(not(target_os = "windows"))]
        let gpu_stats = GpuSample::default();

        let gpu_temp_c = gpu_stats.temp_c.or_else(|| {
            self.components
                .list()
                .iter()
                .find_map(|c| {
                    let label = c.label().to_ascii_lowercase();
                    if label.contains("gpu") {
                        c.temperature().filter(|t| t.is_finite() && *t > 0.0 && *t < 130.0)
                    } else {
                        None
                    }
                })
                .map(round1)
        });

        #[cfg(target_os = "windows")]
        let (battery_percent, battery_charging, power_plugged_in) = read_windows_power_status();
        #[cfg(not(target_os = "windows"))]
        let (battery_percent, battery_charging, power_plugged_in) = (None, None, None);

        let uptime_seconds = System::uptime();

        SystemTelemetryPayload {
            cpu_percent: round1(cpu_percent),
            ram_used_gb: round1(ram_used_gb),
            ram_total_gb: round1(ram_total_gb),
            ram_percent: round1(ram_percent),
            gpu_percent: gpu_stats.percent.map(round1),
            disk_percent: round1(disk_percent),
            network_up_kbps,
            network_down_kbps,
            uptime_seconds,
            cpu_per_core,
            cpu_clock_mhz,
            cpu_temp_c,
            gpu_vram_used_mb: gpu_stats.vram_used_mb.map(round1),
            gpu_vram_total_mb: gpu_stats.vram_total_mb.map(round1),
            gpu_clock_mhz: gpu_stats.clock_mhz,
            gpu_temp_c,
            ram_available_gb: round1(ram_available_gb),
            disk_read_kbps,
            disk_write_kbps,
            disks: disk_entries,
            network_adapters: adapters,
            battery_percent,
            battery_charging,
            power_plugged_in,
        }
    }
}

fn round1(v: f32) -> f32 {
    if !v.is_finite() {
        return 0.0;
    }
    (v * 10.0).round() / 10.0
}

#[derive(Debug, Default)]
struct GpuSample {
    percent: Option<f32>,
    vram_used_mb: Option<f32>,
    vram_total_mb: Option<f32>,
    clock_mhz: Option<u64>,
    temp_c: Option<f32>,
}

#[cfg(target_os = "windows")]
fn read_windows_power_status() -> (Option<f32>, Option<bool>, Option<bool>) {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut status = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut status) }.is_err() {
        return (None, None, None);
    }
    let plugged_in = match status.ACLineStatus {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    };
    // 128 = no system battery, 255 = unknown
    if status.BatteryFlag == 128 || status.BatteryLifePercent == 255 {
        return (None, None, plugged_in);
    }
    let pct = (status.BatteryLifePercent.min(100)) as f32;
    let charging = Some((status.BatteryFlag & 8) != 0);
    (Some(pct), charging, plugged_in)
}

#[cfg(target_os = "windows")]
struct WindowsGpuMonitor {
    query: windows::Win32::System::Performance::PDH_HQUERY,
    util_counter: windows::Win32::System::Performance::PDH_HCOUNTER,
    vram_counter: Option<windows::Win32::System::Performance::PDH_HCOUNTER>,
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
            let mut util_counter = windows::Win32::System::Performance::PDH_HCOUNTER::default();
            let util_path = w!(r"\GPU Engine(*engtype_3D)\Utilization Percentage");
            if PdhAddEnglishCounterW(query, util_path, 0, &mut util_counter) != 0 {
                let _ = PdhCloseQuery(query);
                return None;
            }
            let mut vram_counter_raw = windows::Win32::System::Performance::PDH_HCOUNTER::default();
            let vram_path = w!(r"\GPU Adapter Memory(*)\Dedicated Usage");
            let vram_counter =
                if PdhAddEnglishCounterW(query, vram_path, 0, &mut vram_counter_raw) == 0 {
                    Some(vram_counter_raw)
                } else {
                    None
                };

            let primed = PdhCollectQueryData(query) == 0;
            Some(Self {
                query,
                util_counter,
                vram_counter,
                primed,
            })
        }
    }

    fn sum_pdh_array(counter: windows::Win32::System::Performance::PDH_HCOUNTER) -> Option<f64> {
        use windows::Win32::System::Performance::{
            PdhGetFormattedCounterArrayW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE,
        };

        unsafe {
            let mut buf_size: u32 = 0;
            let mut item_count: u32 = 0;
            let _ = PdhGetFormattedCounterArrayW(
                counter,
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
                counter,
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
            Some(total)
        }
    }

    fn sample(&mut self) -> GpuSample {
        use windows::Win32::System::Performance::PdhCollectQueryData;

        unsafe {
            if PdhCollectQueryData(self.query) != 0 {
                return GpuSample::default();
            }
            if !self.primed {
                self.primed = true;
                return GpuSample::default();
            }
        }

        let percent = Self::sum_pdh_array(self.util_counter).map(|t| t.clamp(0.0, 100.0) as f32);
        let vram_used_mb = self
            .vram_counter
            .and_then(Self::sum_pdh_array)
            .map(|bytes| (bytes / (1024.0 * 1024.0)) as f32);

        GpuSample {
            percent,
            vram_used_mb,
            vram_total_mb: None,
            clock_mhz: None,
            temp_c: None,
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
