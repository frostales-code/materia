use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, Url};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct BackendProcess {
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<WinJobHandle>,
}

impl BackendProcess {
    fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(windows)]
        {
            self.job.take();
        }
    }
}

impl Drop for BackendProcess {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(windows)]
struct WinJobHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WinJobHandle {}

#[cfg(windows)]
impl Drop for WinJobHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn attach_kill_on_close_job(child: &Child) -> Option<WinJobHandle> {
    use std::mem::size_of;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_set == 0 {
            windows_sys::Win32::Foundation::CloseHandle(job);
            return None;
        }
        let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        if AssignProcessToJobObject(job, proc_handle) == 0 {
            windows_sys::Win32::Foundation::CloseHandle(job);
            return None;
        }
        Some(WinJobHandle(job))
    }
}

fn pick_free_loopback_port() -> Result<u16, String> {
    for port in 18765..=18775 {
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return Ok(port);
        }
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("无法绑定本机回环端口 127.0.0.1:0: {e}"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("无法读取已分配端口: {e}"))
}

fn find_repo_root() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("MATERIA_ROOT") {
        let p = PathBuf::from(explicit);
        if p.join("server").join("app.py").is_file() {
            return Some(p);
        }
    }

    let mut seeds = Vec::new();
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            seeds.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = env::current_dir() {
        seeds.push(cwd);
    }

    for seed in seeds {
        let mut cur: Option<&Path> = Some(seed.as_path());
        while let Some(dir) = cur {
            if dir.join("server").join("app.py").is_file() {
                return Some(dir.to_path_buf());
            }
            cur = dir.parent();
        }
    }
    None
}

enum LaunchMode {
    Sidecar(PathBuf),
    Python { python: PathBuf },
}

fn resolve_launcher() -> Result<(LaunchMode, PathBuf), String> {
    // 1. Standalone packaged sidecar next to the desktop executable
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in ["materia-server.exe", "materia-server"] {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Ok((LaunchMode::Sidecar(candidate), dir.to_path_buf()));
                }
            }
        }
    }

    let repo_root = find_repo_root().ok_or_else(|| {
        "未找到 MATERIA 工程根目录（缺少 server/app.py）。可设置环境变量 MATERIA_ROOT 指向项目目录。"
            .to_string()
    })?;

    if !repo_root.join("client").join("dist").join("index.html").is_file() {
        return Err(format!(
            "前端产物缺失：{}\\client\\dist\\index.html。请先在 client 目录执行 npm run build。",
            repo_root.display()
        ));
    }

    // 2. Explicit Python path via env var
    if let Ok(py_env) = env::var("MATERIA_PYTHON") {
        let p = PathBuf::from(py_env);
        if p.is_file() {
            return Ok((LaunchMode::Python { python: p }, repo_root));
        }
    }

    // 3. Project-local or sibling venv (zero hardcoded user paths)
    let mut py_candidates = vec![
        repo_root.join(".venv").join("Scripts").join("python.exe"),
        repo_root.join(".venv").join("bin").join("python"),
    ];
    if let Some(parent) = repo_root.parent() {
        py_candidates.push(
            parent
                .join("material-alpha-poc")
                .join(".venv")
                .join("Scripts")
                .join("python.exe"),
        );
    }
    for cand in py_candidates {
        if cand.is_file() {
            return Ok((LaunchMode::Python { python: cand }, repo_root));
        }
    }

    // 4. Fallback to system python on PATH
    Ok((
        LaunchMode::Python {
            python: PathBuf::from(if cfg!(windows) { "python.exe" } else { "python3" }),
        },
        repo_root,
    ))
}

fn resolve_data_dir() -> Result<PathBuf, String> {
    for key in ["MATERIA_DATA_DIR", "MATERIAL_ALPHA_DATA_DIR"] {
        if let Ok(custom) = env::var(key) {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                fs::create_dir_all(&p)
                    .map_err(|e| format!("无法创建数据目录 {}: {e}", p.display()))?;
                return Ok(p);
            }
        }
    }

    let base = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| env::var_os("XDG_DATA_HOME").map(PathBuf::from))
        .unwrap_or_else(env::temp_dir);
    let data_dir = base.join("MATERIA").join("data");
    fs::create_dir_all(&data_dir)
        .map_err(|e| format!("无法初始化本地数据目录 {}: {e}", data_dir.display()))?;
    Ok(data_dir)
}

fn probe_http(port: u16, path: &str) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 512];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn set_splash_status(window: &tauri::WebviewWindow, msg: &str, is_error: bool) {
    let quoted = serde_json::to_string(msg).unwrap_or_else(|_| "\"启动状态更新\"".to_string());
    let script = format!("window.__setDesktopStatus && window.__setDesktopStatus({quoted}, {is_error});");
    let _ = window.eval(&script);
}

fn spawn_backend(port: u16, data_dir: &Path) -> Result<(Child, String), String> {
    let (launcher, workdir) = resolve_launcher()?;
    let mut log_path = data_dir.join("desktop-backend.log");
    let prev_log = data_dir.join("desktop-backend.prev.log");
    if log_path.is_file() {
        let _ = fs::remove_file(&prev_log);
        let _ = fs::rename(&log_path, &prev_log);
    }
    let log_file = match fs::File::create(&log_path) {
        Ok(f) => f,
        Err(_) => {
            log_path = data_dir.join(format!("desktop-backend-{port}.log"));
            fs::File::create(&log_path)
                .map_err(|e| format!("无法创建后端日志 {}: {e}", log_path.display()))?
        }
    };
    let log_err = log_file
        .try_clone()
        .map_err(|e| format!("无法复制日志句柄: {e}"))?;

    let mut cmd = match &launcher {
        LaunchMode::Sidecar(bin) => {
            let mut c = Command::new(bin);
            c.args(["--host", "127.0.0.1", "--port", &port.to_string()]);
            c
        }
        LaunchMode::Python { python } => {
            let mut c = Command::new(python);
            c.args([
                "-m",
                "uvicorn",
                "server.app:app",
                "--host",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--log-level",
                "warning",
            ]);
            c
        }
    };

    cmd.current_dir(&workdir)
        .env("MATERIAL_ALPHA_DATA_DIR", data_dir)
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动本地 FastAPI 失败: {e}（日志：{}）", log_path.display()))?;

    Ok((child, log_path.display().to_string()))
}

pub fn run() {
    let backend_state = Arc::new(Mutex::new(BackendProcess {
        child: None,
        #[cfg(windows)]
        job: None,
    }));
    let setup_backend = Arc::clone(&backend_state);
    let exit_backend = Arc::clone(&backend_state);

    let app = tauri::Builder::default()
        .setup(move |app| {
            let Some(window) = app.get_webview_window("main") else {
                return Ok(());
            };
            let backend_ref = Arc::clone(&setup_backend);

            thread::spawn(move || {
                let port = match pick_free_loopback_port() {
                    Ok(p) => p,
                    Err(err) => {
                        set_splash_status(&window, &err, true);
                        return;
                    }
                };
                let data_dir = match resolve_data_dir() {
                    Ok(d) => d,
                    Err(err) => {
                        set_splash_status(&window, &err, true);
                        return;
                    }
                };

                set_splash_status(
                    &window,
                    &format!("正在初始化本地算量与 CAD 引擎 (127.0.0.1:{port})…"),
                    false,
                );

                let (child, log_path) = match spawn_backend(port, &data_dir) {
                    Ok(pair) => pair,
                    Err(err) => {
                        set_splash_status(&window, &err, true);
                        return;
                    }
                };

                #[cfg(windows)]
                let job = attach_kill_on_close_job(&child);

                {
                    if let Ok(mut guard) = backend_ref.lock() {
                        guard.child = Some(child);
                        #[cfg(windows)]
                        {
                            guard.job = job;
                        }
                    }
                }

                let deadline = Instant::now() + Duration::from_secs(20);
                while Instant::now() < deadline {
                    if probe_http(port, "/api/health") {
                        if !probe_http(port, "/") {
                            set_splash_status(&window, "工作台首页不可用，请检查前端资源。", true);
                            return;
                        }
                        let target = format!("http://127.0.0.1:{port}/?desktop=1");
                        let navigation = Url::parse(&target)
                            .map_err(|e| e.to_string())
                            .and_then(|url| window.navigate(url).map_err(|e| e.to_string()));
                        if let Err(err) = navigation {
                            set_splash_status(&window, &format!("无法打开工作台：{err}"), true);
                        }
                        return;
                    }

                    // Abort early if child exited unexpectedly
                    if let Ok(mut guard) = backend_ref.lock() {
                        if let Some(ch) = guard.child.as_mut() {
                            if let Ok(Some(status)) = ch.try_wait() {
                                set_splash_status(
                                    &window,
                                    &format!(
                                        "本地后端提前退出（状态 {status}）。\n请检查日志：{log_path}"
                                    ),
                                    true,
                                );
                                return;
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(120));
                }

                set_splash_status(
                    &window,
                    &format!("等待本地引擎超时（20s）。\n请检查日志：{log_path}"),
                    true,
                );
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building MATERIA desktop application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = exit_backend.lock() {
                guard.shutdown();
            }
        }
    });
}
