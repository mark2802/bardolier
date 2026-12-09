//
//  BardolierClient.swift
//  Bardolier
//
//  The single seam between the app and the engine (app-spec.md §4).
//
//  Everything the app knows about containers, ports, volumes and the SSD it
//  learns by running `bardolier … --json` through here and decoding the result.
//  There is no second path: no `docker` invocation, no reading of manifests, no
//  reimplementation of anything the CLI already decides. If a view seems to
//  need something this file can't ask for, the answer is a new CLI command, not
//  logic in Swift (CLAUDE.md).
//
//  Three rules this file exists to keep:
//
//  1. `--json` is appended by the client, never by a caller. Human output must
//     never reach a parser (cli-spec.md §2).
//  2. Exit status is not the contract — the `{"error":{"code"}}` envelope is.
//     A non-zero exit is decoded into `BardolierFailure.cli` so callers switch on a
//     stable code, and only a MALFORMED failure becomes `.unexpectedFailure`.
//  3. Destructive commands are always given `--force`. The CLI refuses to
//     prompt with no terminal, and under `--json` it refuses outright; the
//     confirmation is the app's job (app-spec.md §6, §9) and must happen
//     BEFORE the call.
//

import Foundation

nonisolated struct BardolierClient: Sendable {
    /// Resolved lazily per call so that installing `bardolier`, or pointing the
    /// preference at it, fixes a first-run failure without relaunching.
    private let locate: @Sendable () throws -> URL

    init(locate: @escaping @Sendable () throws -> URL = BardolierExecutable.resolve) {
        self.locate = locate
    }

    // MARK: - Commands (cli-spec.md §6)

    /// Full status object(s) — §7, the app's primary contract. `project: nil`
    /// means every project. Never fails except PROJECT_NOT_FOUND.
    func status(project: String? = nil) async throws -> BardolierStatus {
        try await run(["status"] + (project.map { [$0] } ?? []))
    }

    /// Projects with archetype and running state. Cheaper than `status`; used
    /// by the New-project window to check for a name collision (§8).
    func list() async throws -> ProjectListOutput {
        try await run(["list"])
    }

    /// Environment check. Called on launch (§4); exits 0 even when findings fail.
    func doctor() async throws -> DoctorOutput {
        try await run(["doctor"])
    }

    /// Every service type the catalogue defines — the list the Services submenu
    /// ticks against (§6) and the New-project window offers (§8). Asking the
    /// CLI is the point: a copy of `services.yml` in Swift is the desync a
    /// single editable catalogue exists to prevent.
    func catalogue() async throws -> CatalogueOutput {
        try await run(["catalogue"])
    }

    /// The effective CLI config — what Preferences shows before it writes (§12).
    func configGet() async throws -> ConfigGetOutput {
        try await run(["config", "get"])
    }

    /// Write one config key. An empty value clears it. Preferences goes through
    /// here rather than editing `config.yml`, so precedence and path expansion
    /// stay the CLI's (cli-spec.md §8).
    func configSet(_ key: ConfigKey, to value: String) async throws -> ConfigSetOutput {
        try await run(["config", "set", key.rawValue, value])
    }

    /// Every configured root — `roots[0]` is the default `new` targets.
    /// `roots` is list-valued and so has its own surface rather than a
    /// `config set` key; Preferences edits the list through these three calls.
    func rootList() async throws -> RootListOutput {
        try await run(["root", "list"])
    }

    /// `name` defaults to the path's basename when omitted.
    func rootAdd(path: String, name: String? = nil) async throws -> RootAddOutput {
        try await run(["root", "add", path] + (name.map { ["--name", $0] } ?? []))
    }

    /// Never touches the directory the root pointed at — this forgets a
    /// location, it does not delete one.
    func rootRemove(name: String) async throws -> RootRemoveOutput {
        try await run(["root", "remove", name])
    }

    /// `root` picks which configured root to create it under;
    /// `nil` defers to the CLI's own default (the first configured root).
    func new(name: String, archetype: Archetype, services: [String] = [], root: String? = nil) async throws -> NewOutput {
        var argv = ["new", name, "--archetype", archetype.rawValue]
        if !services.isEmpty {
            argv += ["--services", services.joined(separator: ",")]
        }
        if let root {
            argv += ["--root", root]
        }
        return try await run(argv)
    }

    /// Clone a project. `root` defaults to the SOURCE's root, not the
    /// first configured one, so omitting it keeps a clone beside its original.
    ///
    /// `withContent` copies `work/`, `data/` and `local/` and fails
    /// PROJECT_RUNNING unless the source is stopped — the app relays that
    /// refusal, it does not stop the project to get around it (§6). `home/` is
    /// never copied, under any flag.
    func clone(source: String, name: String, root: String? = nil, withContent: Bool = false) async throws -> CloneOutput {
        var argv = ["clone", source, name]
        if let root {
            argv += ["--root", root]
        }
        if withContent {
            argv.append("--with-content")
        }
        return try await run(argv)
    }

    /// Move a project to another configured root (§8.2). `root` is
    /// required by the CLI — unlike `clone`'s, there is no meaningful default.
    /// Fails PROJECT_RUNNING on a running project; the app relays that refusal
    /// rather than stopping the project to get around it.
    func move(project: String, root: String) async throws -> MoveOutput {
        try await run(["move", project, "--root", root])
    }

    /// Start a project. `openShell` only sets the CUE in the response — the CLI
    /// spawns no terminal; the app does (app-spec.md §7).
    func up(project: String, openShell: Bool) async throws -> UpOutput {
        try await run(["up", project] + (openShell ? [] : ["--no-shell"]))
    }

    /// `stacks` also stops the project's running stacks (`down --stacks`);
    /// without it they keep running, the CLI's default.
    func down(project: String, stacks: Bool = false) async throws -> DownOutput {
        try await run(["down", project] + (stacks ? ["--stacks"] : []))
    }

    /// Delete a project. Its data lives inside the directory, so a
    /// plain delete refuses PROJECT_HAS_DATA once there is any and `purge` is
    /// the only way through. CONFIRM WITH THE USER FIRST — this always passes
    /// `--force`.
    func delete(project: String, purge: Bool = false) async throws -> DeleteOutput {
        try await run(["delete", project, "--force"] + (purge ? ["--purge"] : []))
    }

    /// Attach a service. Fails PROJECT_RUNNING unless the project is stopped —
    /// the app relays that refusal, it does not work around it (§6).
    func serviceAdd(project: String, service: String) async throws -> ServiceAddOutput {
        try await run(["service", "add", project, service])
    }

    /// Detach a service. The data directory is KEPT and becomes a listed orphan.
    func serviceRemove(project: String, service: String) async throws -> ServiceRemoveOutput {
        try await run(["service", "remove", project, service])
    }

    func serviceList(project: String) async throws -> ServiceListOutput {
        try await run(["service", "list", project])
    }

    /// The exec invocation for a running project's dev container. The app
    /// launches the user's terminal with `exec` verbatim.
    ///
    /// `root: true` appends `--root` (Option-held "Open root shell" in the
    /// menu) — same seam as every other flag this client appends
    /// itself; no caller may append `--root` any more than `--json`.
    func shell(project: String, root: Bool = false) async throws -> ShellInvocation {
        try await run(["shell", project] + (root ? ["--root"] : []))
    }

    func orphanedVolumes() async throws -> OrphanedVolumesOutput {
        try await run(["volumes", "orphaned"])
    }

    /// Destroys data. CONFIRM WITH THE USER FIRST — this passes `--force`.
    /// Reclaim one orphan — a named volume, or a `<project>/<key>` data
    /// directory. `volumes orphaned` names both kinds.
    func removeVolume(name: String) async throws -> VolumeRemoveOutput {
        try await run(["volumes", "rm", name, "--force"])
    }

    /// `stacks` is the user's answer to STACK_RUNNING, never a default.
    func downAll(stacks: Bool = false) async throws -> DownAllOutput {
        try await run(["down-all"] + (stacks ? ["--stacks"] : []))
    }

    /// down-all, holder check, eject. On EJECT_BLOCKED the thrown failure
    /// carries `holders` for the app to render (app-spec.md §10). Never forces.
    ///
    /// `stopDocker` is not a force and is not a default: it answers, up front,
    /// the one question `bardolier eject` would otherwise ask at a terminal the app
    /// does not have — whether it may stop the Docker ENGINE when that VM's
    /// file share is what holds the disk. The user answers it by pressing the
    /// button the blocked panel offers, never by the app deciding.
    /// `root` names which configured root to eject — required
    /// unless exactly one configured root is a mounted, removable volume.
    ///
    /// `stacks`, like `stopDocker`, is the user's answer to a refusal
    /// (STACK_RUNNING), given by pressing the button that says so.
    func eject(root: String? = nil, stopDocker: Bool = false, stacks: Bool = false) async throws -> EjectOutput {
        try await run(["eject"] + (root.map { [$0] } ?? []) + (stopDocker ? ["--stop-docker"] : []) + (stacks ? ["--stacks"] : []))
    }

    /// Every mounted, removable root, best-effort. Never throws for
    /// a blocked disk — that comes back as one `EjectAllResult` with
    /// `ejected: false` alongside whichever others succeeded; only
    /// `EJECT_NOT_APPLICABLE` (no removable root at all) is a thrown failure.
    func ejectAll(stopDocker: Bool = false, stacks: Bool = false) async throws -> EjectAllOutput {
        try await run(["eject", "--all"] + (stopDocker ? ["--stop-docker"] : []) + (stacks ? ["--stacks"] : []))
    }

    // MARK: Stacks (cli-spec.md §6)

    /// `dryRun` reviews and writes nothing. `expect` is the reviewed file's
    /// sha256: the real run refuses STACK_CHANGED if the bytes moved since.
    func stackAdd(
        project: String, name: String, file: String, projectDir: String?, envFile: String?,
        dryRun: Bool, expect: String?
    ) async throws -> StackAddOutput {
        var argv = ["stack", "add", project, name, "--file", file]
        if let projectDir { argv += ["--project-dir", projectDir] }
        if let envFile { argv += ["--env-file", envFile] }
        if dryRun { argv.append("--dry-run") }
        if let expect { argv += ["--expect", expect] }
        return try await run(argv)
    }

    /// Refused while the stack runs. `--force` stands in for the terminal's
    /// diff prompt, so it is sent only with `--expect`: the consent is to the
    /// bytes that were reviewed, never to whatever the file holds now.
    func stackUpdate(
        project: String, name: String, file: String, envFile: String?,
        dryRun: Bool, expect: String?
    ) async throws -> StackUpdateOutput {
        var argv = ["stack", "update", project, name, "--file", file]
        if let envFile { argv += ["--env-file", envFile] }
        if dryRun { argv.append("--dry-run") }
        if let expect { argv += ["--expect", expect, "--force"] }
        return try await run(argv)
    }


    func stackUp(project: String, stack: String) async throws -> StackUpOutput {
        try await run(["stack", "up", project, stack])
    }

    func stackDown(project: String, stack: String) async throws -> StackDownOutput {
        try await run(["stack", "down", project, stack])
    }

    /// Refused while the stack or the dev container runs; the app relays that.
    func stackLink(project: String, stack: String, off: Bool) async throws -> StackLinkOutput {
        try await run(["stack", "link", project, stack] + (off ? ["--off"] : []))
    }

    /// CONFIRM WITH THE USER FIRST. `volumes/` is kept as an orphan.
    func stackRemove(project: String, stack: String) async throws -> StackRemoveOutput {
        try await run(["stack", "remove", project, stack])
    }

    func build(archetype: Archetype? = nil) async throws -> BuildOutput {
        try await run(["build"] + (archetype.map { ["--archetype", $0.rawValue] } ?? []))
    }

    /// Refresh Claude Code and OS packages (phase 41). Slow — a `--no-cache`
    /// rebuild of every base image built here. Running projects are untouched.
    func update() async throws -> UpdateOutput {
        try await run(["update"])
    }

    /// Read-only: installed vs current Claude Code per base image.
    func updateCheck() async throws -> UpdateCheckOutput {
        try await run(["update", "--check"])
    }

    /// Cheapest possible round trip — used to prove the resolved binary works.
    func version() async throws -> VersionOutput {
        try await run(["--version"])
    }

    // MARK: - Invocation

    /// Decoder for every payload. Snake case is converted here, in one place,
    /// so the models can read like the schema files (see BardolierModels.swift).
    /// Built per call rather than shared: a JSONDecoder is not Sendable, and
    /// commands run concurrently.
    static var decoder: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }

    /// Run one command and decode its payload. `--json` is appended here so no
    /// caller can forget it.
    func run<Payload: Decodable>(_ argv: [String]) async throws -> Payload {
        let executable = try locate()
        let arguments = argv + ["--json"]
        let result = try await Self.execute(executable: executable, arguments: arguments)

        // The envelope, not the exit status, is the contract (§2). Decode a
        // failure first so a command that fails informatively stays informative.
        if result.exitCode != 0 {
            if let envelope = try? Self.decoder.decode(BardolierErrorEnvelope.self, from: result.stdout) {
                throw BardolierFailure.cli(envelope.error)
            }
            throw BardolierFailure.unexpectedFailure(
                exitCode: result.exitCode,
                stdout: result.stdoutText,
                stderr: result.stderrText
            )
        }

        do {
            return try Self.decoder.decode(Payload.self, from: result.stdout)
        } catch {
            // Exit 0 with an unreadable payload means the frozen schema and
            // these models have diverged. Say so plainly rather than showing
            // the user a Swift decoding error.
            throw BardolierFailure.decodingFailed(
                command: argv.joined(separator: " "),
                underlying: String(describing: error),
                stdout: result.stdoutText
            )
        }
    }

    private struct ExecutionResult {
        let exitCode: Int32
        let stdout: Data
        let stderr: Data

        var stdoutText: String { String(decoding: stdout, as: UTF8.self) }
        var stderrText: String { String(decoding: stderr, as: UTF8.self) }
    }

    /// Launch, drain both pipes concurrently, wait for exit.
    ///
    /// The pipes are drained on their own threads rather than after exit: a
    /// child that outruns the 64 KB pipe buffer would block forever writing
    /// while we waited for it to finish. A DispatchGroup joins the two reads
    /// and the termination callback into the single `await` below.
    private static func execute(executable: URL, arguments: [String]) async throws -> ExecutionResult {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments

        // A GUI app's PATH can't find node, docker or diskutil — see
        // BardolierExecutable. Everything else is inherited unchanged, so
        // BARDOLIER_ROOT and friends still work when launched from a shell.
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = BardolierExecutable.childSearchPath
        process.environment = environment

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe
        // No terminal, and nothing to answer: a destructive command without
        // --force must fail rather than sit on a prompt (cli/src/confirm.ts).
        process.standardInput = FileHandle.nullDevice

        let collected = OutputBox()
        let group = DispatchGroup()

        group.enter()
        process.terminationHandler = { _ in group.leave() }

        do {
            try process.run()
        } catch {
            process.terminationHandler = nil
            group.leave()
            throw BardolierFailure.launchFailed(path: executable.path, underlying: error.localizedDescription)
        }

        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            collected.setStandardOutput(stdoutPipe.fileHandleForReading.readDataToEndOfFile())
            group.leave()
        }
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            collected.setStandardError(stderrPipe.fileHandleForReading.readDataToEndOfFile())
            group.leave()
        }

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            group.notify(queue: .global(qos: .userInitiated)) {
                continuation.resume()
            }
        }

        return ExecutionResult(
            exitCode: process.terminationStatus,
            stdout: collected.standardOutput,
            stderr: collected.standardError
        )
    }
}

/// Somewhere for two reader threads to put their bytes. Small enough to keep
/// here; a lock is the whole of it.
private nonisolated final class OutputBox: @unchecked Sendable {
    private let lock = NSLock()
    private var out = Data()
    private var err = Data()

    func setStandardOutput(_ data: Data) {
        lock.withLock { out = data }
    }

    func setStandardError(_ data: Data) {
        lock.withLock { err = data }
    }

    var standardOutput: Data { lock.withLock { out } }
    var standardError: Data { lock.withLock { err } }
}
