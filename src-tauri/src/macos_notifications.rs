use std::{
    fs,
    path::{Path, PathBuf},
};

const DEFAULT_PRODUCT_NAME: &str = "Agent Control Plane";

fn app_bundle_filename(product_name: Option<&str>) -> String {
    let trimmed = product_name.map(str::trim).filter(|name| !name.is_empty());
    format!("{}.app", trimmed.unwrap_or(DEFAULT_PRODUCT_NAME))
}

/// If `exe_path` is inside a macOS `.app` bundle (`.../<Name>.app/Contents/MacOS/<exe>`),
/// returns the path to `<Name>.app`.
pub(crate) fn enclosing_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name().and_then(|name| name.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|name| name.to_str()) != Some("Contents") {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    if bundle_dir.extension().and_then(|ext| ext.to_str()) != Some("app") {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

/// Ordered candidate `.app` bundle locations to inspect if LaunchServices has not yet
/// indexed the application bundle identifier.
pub(crate) fn candidate_app_bundle_paths(
    exe_path: Option<&Path>,
    product_name: Option<&str>,
    home_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let bundle_name = app_bundle_filename(product_name);
    let mut candidates = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    };

    if let Some(exe) = exe_path {
        if let Some(bundle) = enclosing_app_bundle(exe) {
            push_unique(bundle);
        }
        // In dev builds (`.../target/debug/<bin>` or `.../target/<triple>/debug/<bin>`),
        // check sibling bundle outputs produced by `tauri build`.
        if let Some(profile_dir) = exe.parent() {
            if let Some(target_dir) = profile_dir.parent() {
                push_unique(
                    target_dir
                        .join("release")
                        .join("bundle")
                        .join("macos")
                        .join(&bundle_name),
                );
                push_unique(
                    target_dir
                        .join("debug")
                        .join("bundle")
                        .join("macos")
                        .join(&bundle_name),
                );
            }
        }
    }

    push_unique(PathBuf::from("/Applications").join(&bundle_name));
    if let Some(home) = home_dir {
        push_unique(home.join("Applications").join(&bundle_name));
    }

    candidates
}

/// Checks whether a macOS XML `Info.plist` file declares `CFBundleIdentifier == expected_identifier`.
pub(crate) fn info_plist_matches_bundle_identifier(
    plist_path: &Path,
    expected_identifier: &str,
) -> bool {
    let Ok(contents) = fs::read_to_string(plist_path) else {
        return false;
    };
    let key_tag = "<key>CFBundleIdentifier</key>";
    let Some(key_index) = contents.find(key_tag) else {
        return false;
    };
    let after_key = contents[key_index + key_tag.len()..].trim_start();
    let Some(after_open) = after_key.strip_prefix("<string>") else {
        return false;
    };
    let Some(end_index) = after_open.find("</string>") else {
        return false;
    };
    after_open[..end_index].trim() == expected_identifier
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{candidate_app_bundle_paths, info_plist_matches_bundle_identifier};
    use std::{
        ffi::{CStr, c_char, c_void},
        os::unix::ffi::OsStrExt,
        path::Path,
        ptr,
        sync::Once,
    };

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[cfg(target_arch = "aarch64")]
    pub(super) type ObjcBool = bool;
    #[cfg(target_arch = "aarch64")]
    pub(super) const OBJC_YES: ObjcBool = true;
    #[cfg(target_arch = "aarch64")]
    const SHOULD_PRESENT_ENCODING: &CStr = c"B@:@@";

    #[cfg(not(target_arch = "aarch64"))]
    pub(super) type ObjcBool = i8;
    #[cfg(not(target_arch = "aarch64"))]
    pub(super) const OBJC_YES: ObjcBool = 1;
    #[cfg(not(target_arch = "aarch64"))]
    const SHOULD_PRESENT_ENCODING: &CStr = c"c@:@@";

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> *const c_void;
        fn CFURLCreateFromFileSystemRepresentation(
            alloc: *const c_void,
            buffer: *const u8,
            buf_len: isize,
            is_directory: u8,
        ) -> *const c_void;
        fn CFArrayGetCount(the_array: *const c_void) -> isize;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSCopyApplicationURLsForBundleIdentifier(
            in_bundle_identifier: *const c_void,
            out_error: *mut *const c_void,
        ) -> *const c_void;
        fn LSRegisterURL(in_url: *const c_void, in_update: u8) -> i32;
    }

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *const c_void;
        fn class_addMethod(
            cls: *mut c_void,
            name: *const c_void,
            imp: *const c_void,
            types: *const c_char,
        ) -> ObjcBool;
    }

    extern "C" fn should_present_notification(
        _this: *const c_void,
        _cmd: *const c_void,
        _center: *const c_void,
        _notification: *const c_void,
    ) -> ObjcBool {
        OBJC_YES
    }

    static CONFIGURE_DELEGATE: Once = Once::new();
    static CONFIGURE_APP: Once = Once::new();

    /// Ensures `mac-notification-sys`'s `NotificationCenterDelegate` implements
    /// `userNotificationCenter:shouldPresentNotification:` returning `YES`, so macOS
    /// shows notification banners even when Agent Control Plane is the foreground app.
    pub(super) fn ensure_foreground_presentation() {
        CONFIGURE_DELEGATE.call_once(|| unsafe {
            let cls = objc_getClass(c"NotificationCenterDelegate".as_ptr());
            if cls.is_null() {
                return;
            }
            let sel = sel_registerName(c"userNotificationCenter:shouldPresentNotification:".as_ptr());
            let _ = class_addMethod(
                cls,
                sel,
                should_present_notification as *const c_void,
                SHOULD_PRESENT_ENCODING.as_ptr(),
            );
        });
    }

    pub(super) fn is_bundle_identifier_registered(bundle_identifier: &str) -> bool {
        if bundle_identifier.is_empty() {
            return false;
        }
        unsafe {
            let cf_id = CFStringCreateWithBytes(
                ptr::null(),
                bundle_identifier.as_ptr(),
                bundle_identifier.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
                0,
            );
            if cf_id.is_null() {
                return false;
            }
            let urls = LSCopyApplicationURLsForBundleIdentifier(cf_id, ptr::null_mut());
            CFRelease(cf_id);
            if urls.is_null() {
                return false;
            }
            let count = CFArrayGetCount(urls);
            CFRelease(urls);
            count > 0
        }
    }

    fn register_bundle_with_launch_services(bundle_path: &Path) -> bool {
        let bytes = bundle_path.as_os_str().as_bytes();
        if bytes.is_empty() {
            return false;
        }
        unsafe {
            let cf_url = CFURLCreateFromFileSystemRepresentation(
                ptr::null(),
                bytes.as_ptr(),
                bytes.len() as isize,
                1,
            );
            if cf_url.is_null() {
                return false;
            }
            let status = LSRegisterURL(cf_url, 0);
            CFRelease(cf_url);
            status == 0
        }
    }

    /// Configures `mac-notification-sys` with the app's own bundle identifier before
    /// `tauri-plugin-notification` can lock it to `"com.apple.Terminal"` in dev builds.
    pub(super) fn configure_notification_application(identifier: &str, product_name: Option<&str>) {
        ensure_foreground_presentation();
        CONFIGURE_APP.call_once(|| {
            if !is_bundle_identifier_registered(identifier) {
                let exe_path = std::env::current_exe().ok();
                let home_dir = std::env::var_os("HOME").map(std::path::PathBuf::from);
                for candidate in
                    candidate_app_bundle_paths(exe_path.as_deref(), product_name, home_dir.as_deref())
                {
                    if info_plist_matches_bundle_identifier(
                        &candidate.join("Contents").join("Info.plist"),
                        identifier,
                    ) && register_bundle_with_launch_services(&candidate)
                        && is_bundle_identifier_registered(identifier)
                    {
                        break;
                    }
                }
            }
            // `mac_notification_sys::set_application` is guarded by a process-wide `Once`.
            // Calling it here with our app's identifier wins over `tauri-plugin-notification`,
            // which hardcodes `"com.apple.Terminal"` whenever `tauri::is_dev()` is true.
            // If no matching `.app` bundle exists anywhere on disk yet, `mac-notification-sys`
            // falls back to `"com.apple.Terminal"` so dev notifications still deliver.
            let _ = mac_notification_sys::set_application(identifier);
        });
    }
}

/// Configures platform notification identity before delivering a notification.
///
/// On macOS, `tauri-plugin-notification` forces `"com.apple.Terminal"` in dev mode
/// (`tauri::is_dev()`), causing notifications to appear as Terminal notifications even when
/// `Agent Control Plane.app` is installed or built locally. Calling this before building a
/// notification binds the notification sender to the app's own bundle identifier and ensures
/// banners still present while the app is frontmost.
pub(crate) fn configure_notification_application(identifier: &str, product_name: Option<&str>) {
    #[cfg(target_os = "macos")]
    imp::configure_notification_application(identifier, product_name);

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (identifier, product_name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn enclosing_app_bundle_detects_macos_bundle_executables() {
        let bundled = Path::new(
            "/Applications/Agent Control Plane.app/Contents/MacOS/agent-control-plane",
        );
        assert_eq!(
            enclosing_app_bundle(bundled),
            Some(PathBuf::from("/Applications/Agent Control Plane.app"))
        );

        let dev_binary = Path::new("/tmp/project/src-tauri/target/debug/agent-control-plane");
        assert_eq!(enclosing_app_bundle(dev_binary), None);
    }

    #[test]
    fn candidate_app_bundle_paths_prioritizes_enclosing_then_build_then_applications() {
        let exe = Path::new("/repo/src-tauri/target/debug/agent-control-plane");
        let home = Path::new("/Users/tester");
        let paths = candidate_app_bundle_paths(Some(exe), Some("Agent Control Plane"), Some(home));
        assert_eq!(
            paths,
            vec![
                PathBuf::from(
                    "/repo/src-tauri/target/release/bundle/macos/Agent Control Plane.app"
                ),
                PathBuf::from("/repo/src-tauri/target/debug/bundle/macos/Agent Control Plane.app"),
                PathBuf::from("/Applications/Agent Control Plane.app"),
                PathBuf::from("/Users/tester/Applications/Agent Control Plane.app"),
            ]
        );

        let bundled_exe = Path::new(
            "/Applications/Agent Control Plane.app/Contents/MacOS/agent-control-plane",
        );
        let bundled_paths =
            candidate_app_bundle_paths(Some(bundled_exe), Some("Agent Control Plane"), Some(home));
        assert_eq!(
            bundled_paths.first(),
            Some(&PathBuf::from("/Applications/Agent Control Plane.app"))
        );
        assert_eq!(
            bundled_paths
                .iter()
                .filter(|path| **path == Path::new("/Applications/Agent Control Plane.app"))
                .count(),
            1
        );
    }

    #[test]
    fn info_plist_matches_bundle_identifier_checks_cf_bundle_identifier() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("acp-plist-test-{unique}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        let plist = dir.join("Info.plist");
        fs::write(
            &plist,
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
    <key>CFBundleDisplayName</key>
    <string>Agent Control Plane</string>
    <key>CFBundleIdentifier</key>
    <string>com.agentcontrolplane.desktop</string>
</dict>
</plist>"#,
        )
        .expect("write plist");

        assert!(info_plist_matches_bundle_identifier(
            &plist,
            "com.agentcontrolplane.desktop"
        ));
        assert!(!info_plist_matches_bundle_identifier(
            &plist,
            "com.apple.Terminal"
        ));
        assert!(!info_plist_matches_bundle_identifier(
            &dir.join("Missing.plist"),
            "com.agentcontrolplane.desktop"
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_notification_configuration_installs_foreground_delegate_and_preserves_app_bundle_id() {
        use std::ffi::{CStr, c_char, c_void};

        #[link(name = "objc")]
        unsafe extern "C" {
            fn objc_getClass(name: *const c_char) -> *mut c_void;
            fn sel_registerName(name: *const c_char) -> *const c_void;
            fn class_respondsToSelector(cls: *mut c_void, sel: *const c_void) -> imp::ObjcBool;
            fn objc_msgSend();
        }

        let identifier = "com.agentcontrolplane.desktop";

        configure_notification_application(identifier, Some("Agent Control Plane"));

        unsafe {
            let cls = objc_getClass(c"NotificationCenterDelegate".as_ptr());
            assert!(!cls.is_null(), "NotificationCenterDelegate should be linked");
            let sel =
                sel_registerName(c"userNotificationCenter:shouldPresentNotification:".as_ptr());
            assert_eq!(
                class_respondsToSelector(cls, sel),
                imp::OBJC_YES,
                "NotificationCenterDelegate must implement shouldPresentNotification:"
            );
        }

        // Simulate `tauri-plugin-notification` in dev mode attempting to override to Terminal.
        let override_result = mac_notification_sys::set_application("com.apple.Terminal");
        assert!(
            override_result.is_err(),
            "Subsequent set_application(\"com.apple.Terminal\") must be rejected once configured"
        );

        if imp::is_bundle_identifier_registered(identifier) {
            let main_bundle_id = unsafe {
                let msg_send_obj: unsafe extern "C" fn(*mut c_void, *const c_void) -> *mut c_void =
                    std::mem::transmute(objc_msgSend as *const ());
                let msg_send_cstr: unsafe extern "C" fn(*mut c_void, *const c_void) -> *const c_char =
                    std::mem::transmute(objc_msgSend as *const ());
                let ns_bundle_cls = objc_getClass(c"NSBundle".as_ptr());
                assert!(!ns_bundle_cls.is_null());
                let main_bundle = msg_send_obj(ns_bundle_cls, sel_registerName(c"mainBundle".as_ptr()));
                assert!(!main_bundle.is_null());
                let ns_id = msg_send_obj(main_bundle, sel_registerName(c"bundleIdentifier".as_ptr()));
                assert!(!ns_id.is_null());
                let utf8 = msg_send_cstr(ns_id, sel_registerName(c"UTF8String".as_ptr()));
                assert!(!utf8.is_null());
                CStr::from_ptr(utf8).to_str().expect("UTF-8 bundle id").to_owned()
            };
            assert_eq!(main_bundle_id, identifier);
        }
    }
}
