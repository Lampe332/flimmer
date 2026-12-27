//! Whether the Windows firewall lets phones and tablets reach this PC, and the one way to put it right.
//! Flimmer is installed without admin rights, so nothing prepares the firewall. Whoever answers Windows' own question
//! with "Cancel" gets rules that block Flimmer for good: the phone never finds the PC, and nothing says why.
//! Reading needs no rights. For the change this exe starts itself once with admin rights (one question by Windows) and
//! one fixed argument: which program and which rule is never decided from outside.

use serde::Serialize;
use std::path::Path;

const ARG: &str = "--allow-firewall";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum State {
    Ok,
    /// No rule lets Flimmer through.
    Ask,
    /// A rule or a setting shuts Flimmer out.
    Blocked,
    /// Not Windows, or not readable.
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum Failed {
    /// The user said no to Windows' question.
    Declined,
    Other,
}

/// Goes through every rule of the PC (about 12 ms for 1000): call it off the async threads.
pub(crate) fn state() -> State {
    own_exe().map_or(State::Unknown, |exe| state_of(&exe))
}

/// The state for the program at `exe`.
pub(crate) fn state_of(exe: &str) -> State {
    sys::read(exe).unwrap_or(State::Unknown)
}

/// Lets Flimmer through, after one question by Windows.
pub(crate) async fn allow() -> Result<(), Failed> {
    let work = || {
        sys::run_elevated(&own_exe().ok_or(Failed::Other)?)?;
        if state() == State::Ok { Ok(()) } else { Err(Failed::Other) }
    };
    tokio::task::spawn_blocking(work).await.unwrap_or(Err(Failed::Other))
}

/// The part with admin rights: first thing in `main`. `Some` is the exit code, the program ends with it.
pub fn run_if_asked() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != ARG || args.next().is_some() {
        return None;
    }
    Some(own_exe().map_or(1, |exe| sys::change(&exe)))
}

fn own_exe() -> Option<String> {
    std::env::current_exe().ok().map(|p| plain(&p))
}

/// The real path as the firewall writes it: no links, no short names, no `\\?\`.
fn plain(path: &Path) -> String {
    let real = path.canonicalize().ok().and_then(|p| Some(p.to_str()?.strip_prefix(r"\\?\")?.to_owned()));
    real.filter(|p| !p.starts_with("UNC")).unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/// A network profile that is in use right now.
#[cfg(any(windows, test))]
struct Profile {
    bit: i32,
    on: bool,
    /// "Block all incoming connections": no rule helps.
    shut: bool,
    /// Lets in what no rule mentions.
    open: bool,
}

/// An incoming rule that is switched on.
#[cfg(any(windows, test))]
struct Rule {
    /// Empty: for every program.
    app: String,
    allow: bool,
    protocol: i32,
    profiles: i32,
    ports: String,
    remotes: String,
    /// Tied to a service, a store app, a user, an adapter or the like.
    bound: bool,
}

#[cfg(any(windows, test))]
impl Rule {
    /// Covers every port for the whole home network.
    fn whole(&self) -> bool {
        let any = |s: &str| s.is_empty() || s == "*";
        !self.bound && any(&self.ports) && (any(&self.remotes) || self.remotes.split(',').any(|r| r.trim().eq_ignore_ascii_case("LocalSubnet")))
    }
}

#[cfg(any(windows, test))]
fn same_path(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// As Windows does it: each profile in use counts for itself, and blocking beats allowing.
#[cfg(any(windows, test))]
fn decide(exe: &str, active: &[Profile], rules: &[Rule]) -> State {
    const TCP: i32 = 6;
    const ANY: i32 = 256;
    if active.is_empty() {
        return State::Unknown;
    }
    let mut state = State::Ok;
    for p in active.iter().filter(|p| p.on) {
        let hits = |r: &&Rule| r.profiles & p.bit != 0 && matches!(r.protocol, TCP | ANY) && (r.app.is_empty() || same_path(&r.app, exe));
        // A rule that blocks Flimmer only in part is still in the way. One for every program counts only if it blocks everything.
        if p.shut || rules.iter().filter(hits).any(|r| !r.allow && (!r.app.is_empty() || r.whole())) {
            return State::Blocked;
        }
        if !p.open && !rules.iter().filter(hits).any(|r| r.allow && r.whole()) {
            state = State::Ask;
        }
    }
    state
}

#[cfg(windows)]
mod sys {
    use super::{ARG, Failed, Profile, Rule, State, decide, same_path};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::{
        Win32::{
            Foundation::{E_FAIL, ERROR_CANCELLED, HANDLE, VARIANT_TRUE, WAIT_OBJECT_0},
            NetworkManagement::WindowsFirewall::{
                INetFwPolicy2, INetFwRule, INetFwRule3, NET_FW_ACTION_ALLOW, NET_FW_IP_PROTOCOL_TCP, NET_FW_IP_PROTOCOL_UDP, NET_FW_PROFILE_TYPE2, NET_FW_PROFILE2_ALL,
                NET_FW_PROFILE2_DOMAIN, NET_FW_PROFILE2_PRIVATE, NET_FW_PROFILE2_PUBLIC, NET_FW_RULE_DIR_IN, NetFwPolicy2, NetFwRule,
            },
            System::{
                Com::{CLSCTX_INPROC_SERVER, COINIT, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize, IDispatch},
                Environment::ExpandEnvironmentStringsW,
                Ole::IEnumVARIANT,
                Threading::{GetExitCodeProcess, WaitForSingleObject},
                Variant::VARIANT,
            },
            UI::Shell::{SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW},
        },
        core::{BSTR, HRESULT, HSTRING, Interface, PCWSTR, Result, w},
    };

    /// COM on this thread. Declared before every COM object, so it goes last.
    struct Com(bool);
    impl Com {
        fn start(model: COINIT) -> Self {
            // SAFETY: a plain call. If the thread already runs another model it fails, and COM works all the same.
            Self(unsafe { CoInitializeEx(None, model) }.is_ok())
        }
    }
    impl Drop for Com {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: belongs to the successful start on this thread (`Com` never leaves it).
                unsafe { CoUninitialize() }
            }
        }
    }

    fn policy() -> Result<INetFwPolicy2> {
        // SAFETY: COM runs on this thread (`Com` of the caller).
        unsafe { CoCreateInstance(&NetFwPolicy2, None, CLSCTX_INPROC_SERVER) }
    }

    /// The incoming rules, with the path of the program each is for.
    fn incoming(policy: &INetFwPolicy2) -> Result<Vec<(INetFwRule, String)>> {
        let mut out = Vec::new();
        // SAFETY: plain COM calls on live objects; `Next` gets a slice of its own and `VARIANT` frees itself.
        unsafe {
            let all: IEnumVARIANT = policy.Rules()?._NewEnum()?.cast()?;
            loop {
                let mut item = [VARIANT::default()];
                let mut got = 0;
                all.Next(&mut item, &mut got).ok()?;
                if got == 0 {
                    return Ok(out);
                }
                let rule: INetFwRule = IDispatch::try_from(&item[0])?.cast()?;
                if rule.Direction()? == NET_FW_RULE_DIR_IN {
                    let app = expand(rule.ApplicationName()?.to_string());
                    out.push((rule, app));
                }
            }
        }
    }

    /// `%ProgramFiles%\…` written out.
    fn expand(path: String) -> String {
        if !path.contains('%') {
            return path;
        }
        let mut buf = [0u16; 1024];
        // SAFETY: the source ends with a zero and outlives the call, the target is announced with its size.
        let n = unsafe { ExpandEnvironmentStringsW(&HSTRING::from(&path), Some(&mut buf)) } as usize;
        if (1..=buf.len()).contains(&n) { String::from_utf16_lossy(&buf[..n - 1]) } else { path }
    }

    pub fn read(exe: &str) -> Option<State> {
        let _com = Com::start(COINIT_MULTITHREADED);
        look(exe).ok()
    }

    fn look(exe: &str) -> Result<State> {
        let policy = policy()?;
        let (mut active, mut rules) = (Vec::new(), Vec::new());
        // SAFETY: plain COM queries on live objects.
        unsafe {
            let current = policy.CurrentProfileTypes()?;
            for p in [NET_FW_PROFILE2_DOMAIN, NET_FW_PROFILE2_PRIVATE, NET_FW_PROFILE2_PUBLIC].into_iter().filter(|p| current & p.0 != 0) {
                active.push(profile(&policy, p)?);
            }
            for (rule, app) in incoming(&policy)? {
                if (app.is_empty() || same_path(&app, exe)) && rule.Enabled()?.as_bool() {
                    rules.push(Rule {
                        app,
                        allow: rule.Action()? == NET_FW_ACTION_ALLOW,
                        protocol: rule.Protocol()?,
                        profiles: rule.Profiles()?,
                        ports: rule.LocalPorts()?.to_string(),
                        remotes: rule.RemoteAddresses()?.to_string(),
                        bound: bound(&rule)?,
                    });
                }
            }
        }
        Ok(decide(exe, &active, &rules))
    }

    fn profile(policy: &INetFwPolicy2, p: NET_FW_PROFILE_TYPE2) -> Result<Profile> {
        // SAFETY: plain COM queries on a live object.
        unsafe {
            Ok(Profile {
                bit: p.0,
                on: policy.get_FirewallEnabled(p)?.as_bool(),
                shut: policy.get_BlockAllInboundTraffic(p)?.as_bool(),
                open: policy.get_DefaultInboundAction(p)? == NET_FW_ACTION_ALLOW,
            })
        }
    }

    fn bound(rule: &INetFwRule) -> Result<bool> {
        let set = |s: BSTR, all: &str| !s.is_empty() && s != *all;
        // SAFETY: plain COM queries on a live object.
        unsafe {
            let more: INetFwRule3 = rule.cast()?;
            Ok(set(rule.ServiceName()?, "")
                || set(rule.RemotePorts()?, "*")
                || set(rule.LocalAddresses()?, "*")
                || set(rule.InterfaceTypes()?, "All")
                || set(more.LocalAppPackageId()?, "")
                || set(more.LocalUserOwner()?, ""))
        }
    }

    /// Starts this exe with admin rights and waits for it.
    pub fn run_elevated(exe: &str) -> std::result::Result<(), Failed> {
        let _com = Com::start(COINIT_APARTMENTTHREADED); // the shell asks for it
        let (file, arg) = (HSTRING::from(exe), HSTRING::from(ARG));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: w!("runas"),
            lpFile: PCWSTR(file.as_ptr()),
            lpParameters: PCWSTR(arg.as_ptr()),
            nShow: 0, // SW_HIDE
            ..Default::default()
        };
        // SAFETY: `info` has its size set and its texts outlive the call. The process handle is ours to close, once.
        unsafe {
            ShellExecuteExW(&mut info).map_err(|e| if e.code() == HRESULT::from_win32(ERROR_CANCELLED.0) { Failed::Declined } else { Failed::Other })?;
            if info.hProcess.is_invalid() {
                return Err(Failed::Other);
            }
            let process = OwnedHandle::from_raw_handle(info.hProcess.0);
            let handle = HANDLE(process.as_raw_handle());
            let mut code = 1;
            if WaitForSingleObject(handle, 60_000) != WAIT_OBJECT_0 || GetExitCodeProcess(handle, &mut code).is_err() || code != 0 {
                return Err(Failed::Other);
            }
        }
        Ok(())
    }

    /// 0, or the error code of Windows.
    pub fn change(exe: &str) -> i32 {
        let _com = Com::start(COINIT_MULTITHREADED);
        replace(exe).map_or_else(|e| e.code().0, |()| 0)
    }

    /// Takes away every incoming rule for this exe and adds the one that is right, so a second run changes nothing.
    /// Rules for UDP alone stay: they do not matter here, and without them Windows might ask again.
    fn replace(exe: &str) -> Result<()> {
        let policy = policy()?;
        let ours = incoming(&policy)?.into_iter().filter(|(_, app)| same_path(app, exe));
        // SAFETY: plain COM calls on live objects.
        unsafe {
            for (i, (rule, _)) in ours.enumerate() {
                if rule.Protocol()? == NET_FW_IP_PROTOCOL_UDP.0 {
                    continue;
                }
                // Windows removes by name only, and a stranger's rule may have the same one. So ours first gets a name
                // nobody else has, and goes only if that name really leads to a rule for this exe.
                let name = BSTR::from(format!("Flimmer {} {i} {:?}", std::process::id(), std::time::SystemTime::now()));
                rule.SetName(&name)?;
                let rules = policy.Rules()?;
                if !same_path(&expand(rules.Item(&name)?.ApplicationName()?.to_string()), exe) {
                    return Err(E_FAIL.into());
                }
                rules.Remove(&name)?;
            }
            let rule: INetFwRule = CoCreateInstance(&NetFwRule, None, CLSCTX_INPROC_SERVER)?;
            rule.SetName(&BSTR::from("Flimmer"))?;
            rule.SetApplicationName(&BSTR::from(exe))?;
            rule.SetDirection(NET_FW_RULE_DIR_IN)?;
            rule.SetAction(NET_FW_ACTION_ALLOW)?;
            rule.SetProtocol(NET_FW_IP_PROTOCOL_TCP.0)?;
            rule.SetProfiles(NET_FW_PROFILE2_ALL.0)?;
            rule.SetRemoteAddresses(&BSTR::from("LocalSubnet"))?;
            rule.SetEnabled(VARIANT_TRUE)?;
            policy.Rules()?.Add(&rule)
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use super::{Failed, State};
    pub fn read(_: &str) -> Option<State> {
        None
    }
    pub fn run_elevated(_: &str) -> Result<(), Failed> {
        Err(Failed::Other)
    }
    pub fn change(_: &str) -> i32 {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = r"C:\Users\Me\AppData\Local\Flimmer\Flimmer.exe";
    const PRIVATE: i32 = 2;
    const PUBLIC: i32 = 4;

    fn net(bit: i32) -> Profile {
        Profile { bit, on: true, shut: false, open: false }
    }
    fn rule(allow: bool, profiles: i32) -> Rule {
        Rule { app: EXE.to_lowercase(), allow, protocol: 6, profiles, ports: "*".into(), remotes: "*".into(), bound: false }
    }

    #[test]
    fn blocking_beats_allowing_in_the_profiles_in_use() {
        let on = |rules: &[Rule]| decide(EXE, &[net(PUBLIC)], rules);
        assert_eq!(on(&[]), State::Ask);
        assert_eq!(on(&[rule(true, PUBLIC)]), State::Ok);
        assert_eq!(on(&[rule(true, PUBLIC), rule(false, PUBLIC)]), State::Blocked);
        assert_eq!(on(&[rule(true, PUBLIC), rule(false, PRIVATE)]), State::Ok);
        assert_eq!(on(&[rule(true, PRIVATE)]), State::Ask);
        // two networks at once: both have to let it in, with one rule or with two
        let both = |rules: &[Rule]| decide(EXE, &[net(PRIVATE), net(PUBLIC)], rules);
        assert_eq!(both(&[rule(true, PRIVATE)]), State::Ask);
        assert_eq!(both(&[rule(true, i32::MAX)]), State::Ok);
        assert_eq!(both(&[rule(true, PRIVATE), rule(true, PUBLIC)]), State::Ok);
        assert_eq!(both(&[rule(false, PRIVATE), rule(true, PUBLIC)]), State::Blocked);
    }

    #[test]
    fn only_rules_that_fit_count() {
        let on = |r: Rule| decide(EXE, &[net(PUBLIC)], &[r]);
        assert_eq!(on(Rule { protocol: 17, ..rule(true, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { protocol: 17, ..rule(false, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { protocol: 256, ..rule(true, PUBLIC) }), State::Ok);
        assert_eq!(on(Rule { app: r"C:\other.exe".into(), ..rule(true, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { ports: "80".into(), ..rule(true, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { remotes: "10.0.0.5".into(), ..rule(true, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { remotes: "10.0.0.5,LocalSubnet".into(), ..rule(true, PUBLIC) }), State::Ok);
        // for every program: only a rule without any limit
        assert_eq!(on(Rule { app: String::new(), ..rule(true, PUBLIC) }), State::Ok);
        assert_eq!(on(Rule { app: String::new(), bound: true, ..rule(true, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { app: String::new(), ports: "445".into(), ..rule(false, PUBLIC) }), State::Ask);
        assert_eq!(on(Rule { app: String::new(), ..rule(false, PUBLIC) }), State::Blocked);
    }

    #[test]
    fn the_settings_of_the_profile_count() {
        let with = |p: Profile, rules: &[Rule]| decide(EXE, &[p], rules);
        assert_eq!(with(Profile { on: false, ..net(PUBLIC) }, &[rule(false, PUBLIC)]), State::Ok);
        assert_eq!(with(Profile { shut: true, ..net(PUBLIC) }, &[rule(true, PUBLIC)]), State::Blocked);
        assert_eq!(with(Profile { open: true, ..net(PUBLIC) }, &[]), State::Ok);
        assert_eq!(with(Profile { open: true, ..net(PUBLIC) }, &[rule(false, PUBLIC)]), State::Blocked);
        assert_eq!(decide(EXE, &[], &[rule(true, PUBLIC)]), State::Unknown);
    }
}
