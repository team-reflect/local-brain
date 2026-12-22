//! Whole-process-tree termination for child processes started by the app.
//!
//! Launchers such as npm's `codex` run the real program as a grandchild, and
//! shell rc files start background helpers. Killing only the direct child leaves
//! those running, often still holding its stdout open.

/// Kill every process in the group led by `leader_pid`.
///
/// The leader must have been started as a group leader (`process_group(0)` or
/// `setsid`), and should not have been reaped yet: until then the kernel cannot
/// hand its id to an unrelated process.
///
/// One signal is not enough: a member that is forking at that moment can leave a
/// child the kernel did not signal. Repeat until no live member is left, for at
/// most 100 ms (Linux keeps reporting the unreaped leader itself).
#[cfg(unix)]
pub(crate) fn kill_process_group(leader_pid: u32) {
    const SIGKILL: i32 = 9;
    extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    // `-1` and `0` address every process and our own group respectively.
    let Some(pgid) = i32::try_from(leader_pid).ok().filter(|pid| *pid > 1) else {
        return;
    };
    for _ in 0..20 {
        // SAFETY: `kill` is a plain system call without memory preconditions.
        if unsafe { kill(-pgid, SIGKILL) } != 0 {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
