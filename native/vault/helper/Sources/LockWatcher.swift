// D21: locking the Mac locks every vault. The helper watches for it itself, so
// a compromised Cinna cannot keep a vault open across a screen lock. It also
// fails every Credentials Lock prompt up or queued and tells main
// (`{event:"system.locked", why}`), which locks every agent's credentials and
// drops the lock key, with or without a vault.
import AppKit
import Foundation

final class LockWatcher {
  static let shared = LockWatcher()
  private var tokens: [NSObjectProtocol] = []
  private var signalSource: DispatchSourceSignal?

  func start() {
    let dnc = DistributedNotificationCenter.default()
    tokens.append(dnc.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in
      LockWatcher.systemLocked(why: "screen locked")
    })
    let ws = NSWorkspace.shared.notificationCenter
    let events: [(Notification.Name, String)] = [
      (NSWorkspace.willSleepNotification, "Mac going to sleep"),
      (NSWorkspace.sessionDidResignActiveNotification, "user switched away"),
      (NSWorkspace.willPowerOffNotification, "logout or shutdown"),
    ]
    for (name, why) in events {
      tokens.append(ws.addObserver(forName: name, object: nil, queue: .main) { _ in
        LockWatcher.systemLocked(why: why)
      })
    }
    #if VAULT_TEST_GATE
    // The smoke and live lanes cannot lock the real screen: SIGUSR1 stands in for it.
    signal(SIGUSR1, SIG_IGN)
    let s = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
    s.setEventHandler { LockWatcher.systemLocked(why: "test signal (screen lock stand-in)") }
    s.resume()
    signalSource = s
    #endif
  }

  /// Main queue.
  static func systemLocked(why: String) {
    VaultManager.shared.lockAll(why: why)
    CredentialsLock.systemLocked()
    Control.emit(["event": "system.locked", "why": why])
  }
}
