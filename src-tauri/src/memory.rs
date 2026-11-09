//! Native Windows Working Set trimmer (`EmptyWorkingSet`).
//! Releases cached physical RAM pages from both the Rust host process and all
//! child `msedgewebview2.exe` processes back to the operating system.

#[cfg(target_os = "windows")]
mod win {
    use std::collections::HashSet;
    use std::ffi::c_void;

    type Handle = *mut c_void;
    const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_SET_QUOTA: u32 = 0x0100;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    unsafe extern "system" {
        fn GetCurrentProcess() -> Handle;
        fn GetCurrentProcessId() -> u32;
        fn K32EmptyWorkingSet(h_process: Handle) -> i32;
        fn SetProcessWorkingSetSize(h_process: Handle, min: usize, max: usize) -> i32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> Handle;
        fn Process32FirstW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: Handle, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    pub fn trim_all() {
        unsafe {
            let self_h = GetCurrentProcess();
            let _ = K32EmptyWorkingSet(self_h);
            let _ = SetProcessWorkingSetSize(self_h, usize::MAX, usize::MAX);

            let root_pid = GetCurrentProcessId();
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return;
            }

            let mut entries = Vec::with_capacity(128);
            let mut pe: ProcessEntry32W = std::mem::zeroed();
            pe.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;

            if Process32FirstW(snap, &mut pe) != 0 {
                loop {
                    entries.push((pe.th32_process_id, pe.th32_parent_process_id));
                    if Process32NextW(snap, &mut pe) == 0 {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);

            // Walk the full descendant tree (WebView2 browser -> GPU, renderer, utility processes)
            let mut tree_pids = HashSet::new();
            tree_pids.insert(root_pid);
            loop {
                let mut added = false;
                for &(pid, ppid) in &entries {
                    if tree_pids.contains(&ppid) && tree_pids.insert(pid) {
                        added = true;
                    }
                }
                if !added {
                    break;
                }
            }

            for pid in tree_pids {
                if pid == root_pid {
                    continue;
                }
                let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA, 0, pid);
                if !h.is_null() {
                    let _ = K32EmptyWorkingSet(h);
                    let _ = SetProcessWorkingSetSize(h, usize::MAX, usize::MAX);
                    let _ = CloseHandle(h);
                }
            }
        }
    }
}

pub fn trim_working_set() {
    #[cfg(target_os = "windows")]
    win::trim_all();
}

static TRIM_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Coalesces working-set trim requests onto a background thread after `delay_ms`
/// so track transitions and focus changes flush cached WebView2 heap without blocking UI or audio.
pub fn schedule_trim(delay_ms: u64) {
    let seq = TRIM_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        if TRIM_SEQ.load(std::sync::atomic::Ordering::Relaxed) == seq {
            trim_working_set();
        }
    });
}
