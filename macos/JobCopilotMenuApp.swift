import AppKit
import Foundation

final class JobCopilotMenuDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var statusMenuItem: NSMenuItem!
    private var modelMenuItem: NSMenuItem!
    private var timer: Timer?
    private let rootDir: String
    private let apiBase = "http://127.0.0.1:8000"

    override init() {
        let configured = Bundle.main.object(forInfoDictionaryKey: "JobCopilotRootDir") as? String
        if let configured, !configured.isEmpty {
            self.rootDir = configured
        } else {
            self.rootDir = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("job-application-copilot").path
        }
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "JC ○"

        let menu = NSMenu()
        statusMenuItem = NSMenuItem(title: "Checking backend...", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        modelMenuItem = NSMenuItem(title: "Ollama: Checking...", action: nil, keyEquivalent: "")
        modelMenuItem.isEnabled = false

        menu.addItem(statusMenuItem)
        menu.addItem(modelMenuItem)
        menu.addItem(NSMenuItem.separator())

        let startItem = NSMenuItem(
            title: "Start / Warm Copilot & Ollama",
            action: #selector(startAndWarm),
            keyEquivalent: "s"
        )
        startItem.target = self
        menu.addItem(startItem)

        let stopItem = NSMenuItem(
            title: "Stop Copilot & Ollama (Free RAM)",
            action: #selector(stopAll),
            keyEquivalent: "x"
        )
        stopItem.target = self
        menu.addItem(stopItem)

        menu.addItem(NSMenuItem.separator())

        let pdfsItem = NSMenuItem(
            title: "Open Generated PDFs Folder",
            action: #selector(openOutputFolder),
            keyEquivalent: "o"
        )
        pdfsItem.target = self
        menu.addItem(pdfsItem)

        let logsItem = NSMenuItem(
            title: "Open Logs Folder",
            action: #selector(openLogsFolder),
            keyEquivalent: "l"
        )
        logsItem.target = self
        menu.addItem(logsItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(
            title: "Quit Menu Bar Monitor",
            action: #selector(quitMonitor),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu

        // Auto-start backend + Ollama immediately when user opens JobCopilot.app.
        ensureRunningOnLaunch()
        timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            self?.refreshHealth()
        }
    }

    private func runServiceScript(action: String, completion: (() -> Void)? = nil) {
        DispatchQueue.global(qos: .userInitiated).async {
            let scriptPath = "\(self.rootDir)/backend/scripts/service.sh"
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/bash")
            proc.arguments = [scriptPath, action]
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            try? proc.run()
            proc.waitUntilExit()
            DispatchQueue.main.async {
                completion?()
            }
        }
    }

    private func postOllamaEnsure() {
        guard let url = URL(string: "\(apiBase)/ollama/ensure") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 12
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            DispatchQueue.main.async {
                self?.refreshHealth()
            }
        }.resume()
    }

    private func ensureRunningOnLaunch() {
        guard let url = URL(string: "\(apiBase)/health") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { [weak self] _, resp, _ in
            let online = (resp as? HTTPURLResponse)?.statusCode == 200
            if online {
                self?.postOllamaEnsure()
            } else {
                self?.runServiceScript(action: "start") {
                    self?.postOllamaEnsure()
                }
            }
        }.resume()
    }

    private func refreshHealth() {
        guard let url = URL(string: "\(apiBase)/health") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2.0
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                guard let http = resp as? HTTPURLResponse, http.statusCode == 200, let data else {
                    self.statusItem.button?.title = "JC ○"
                    self.statusMenuItem.title = "Backend: Stopped"
                    self.modelMenuItem.title = "Ollama: Stopped"
                    return
                }

                let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
                let reachable = (json["ollama_reachable"] as? Bool) ?? false
                let installed = (json["model_installed"] as? Bool) ?? false
                let pulling = (json["pull_in_progress"] as? Bool) ?? false
                let model = (json["configured_model"] as? String) ?? "local model"
                let pct = json["pull_percent"] as? Double

                self.statusMenuItem.title = "Backend: Running (127.0.0.1:8000)"
                if reachable && installed {
                    self.statusItem.button?.title = "JC •"
                    self.modelMenuItem.title = "Ollama: Ready (\(model))"
                } else if pulling {
                    let pctText = pct.map { String(format: " %.0f%%", $0) } ?? ""
                    self.statusItem.button?.title = "JC ↓"
                    self.modelMenuItem.title = "Ollama: Pulling \(model)\(pctText)"
                } else if reachable {
                    self.statusItem.button?.title = "JC ◔"
                    self.modelMenuItem.title = "Ollama: Online (model pending)"
                } else {
                    self.statusItem.button?.title = "JC ◔"
                    self.modelMenuItem.title = "Ollama: Starting..."
                }
            }
        }.resume()
    }

    @objc private func startAndWarm() {
        statusMenuItem.title = "Backend: Starting..."
        runServiceScript(action: "start") { [weak self] in
            self?.postOllamaEnsure()
        }
    }

    @objc private func stopAll() {
        statusMenuItem.title = "Backend: Stopping..."
        runServiceScript(action: "stop") { [weak self] in
            self?.refreshHealth()
        }
    }

    @objc private func openOutputFolder() {
        let outURL = URL(fileURLWithPath: "\(rootDir)/backend/output", isDirectory: true)
        try? FileManager.default.createDirectory(at: outURL, withIntermediateDirectories: true)
        NSWorkspace.shared.open(outURL)
    }

    @objc private func openLogsFolder() {
        let logURL = URL(fileURLWithPath: "\(rootDir)/backend/logs", isDirectory: true)
        try? FileManager.default.createDirectory(at: logURL, withIntermediateDirectories: true)
        NSWorkspace.shared.open(logURL)
    }

    @objc private func quitMonitor() {
        timer?.invalidate()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = JobCopilotMenuDelegate()
app.delegate = delegate
app.run()
