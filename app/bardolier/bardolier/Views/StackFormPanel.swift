//
//  StackFormPanel.swift
//  Bardolier
//
//  Add or update a hosted stack (app-spec.md §6.1, phase 46). Review runs the
//  CLI's `--dry-run`; Add/Replace is enabled only after a clean review and
//  sends its `file_sha256` as `--expect`, so the consent covers the bytes that
//  were read. The app never opens the compose file or `stack.env` itself.
//

import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct StackFormPanel: View {
    enum Mode: Hashable {
        case add
        case update(stack: String)
    }

    @EnvironmentObject private var store: BardolierStore

    var projectName: String
    var mode: Mode
    var back: () -> Void

    @State private var name = ""
    @State private var file: String?
    @State private var buildFrom: String?
    @State private var envFile: String?
    @State private var review: Review?
    /// The latest preview refusal, kept apart from `store.lastError`, which the next call clears.
    @State private var problems: [StackProblem] = []
    @State private var changedNotice = false

    /// What the inputs were when reviewed: any change clears the review.
    private struct Inputs: Equatable {
        var name: String
        var file: String?
        var buildFrom: String?
        var envFile: String?
    }

    private enum Plan {
        case add(StackAddOutput)
        case update(StackUpdateOutput)
    }

    private struct Review {
        let inputs: Inputs
        let plan: Plan

        var sha256: String? {
            switch plan {
            case .add(let output): return output.fileSha256
            case .update(let output): return output.fileSha256
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            PanelHeader(title: title, back: back)

            VStack(alignment: .leading, spacing: 6) {
                if case .add = mode {
                    TextField("Stack name (lower-case letters and digits)", text: $name)
                        .textFieldStyle(.roundedBorder)
                }
                picker("Compose file", value: file, choose: chooseFile, clear: nil)
                if case .add = mode {
                    picker("Build from (optional)", value: buildFrom, choose: chooseBuildFrom, clear: { buildFrom = nil })
                }
                picker("Env file (optional)", value: envFile, choose: chooseEnvFile, clear: { envFile = nil })
            }
            .padding(.horizontal, 10)
            .disabled(store.isBusy)

            if changedNotice {
                Text("The file changed after you reviewed it. Review it again.")
                    .font(.caption2)
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 10)
            }
            if !problems.isEmpty {
                problemList
            } else if let current = currentReview {
                planView(current.plan)
            }

            if let error = store.lastError, error.stackProblems.isEmpty, error.code != .stackChanged {
                ErrorBanner(failure: error) { store.clearError() }
            }

            HStack {
                Spacer()
                Button("Cancel", action: back)
                Button("Review") { Task { await runReview() } }
                    .disabled(!canReview)
                Button(confirmLabel) { Task { await commit() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canCommit)
                    .help(canCommit ? confirmHelp : "Review the file first.")
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
        .onChange(of: inputs) { _, _ in
            problems = []
            changedNotice = false
        }
    }

    // MARK: - Fields

    private func picker(_ label: String, value: String?, choose: @escaping () -> Void, clear: (() -> Void)?) -> some View {
        HStack(spacing: 6) {
            VStack(alignment: .leading, spacing: 1) {
                Text(label).font(.caption2).foregroundStyle(.secondary)
                Text(value ?? "None")
                    .font(.caption.monospaced())
                    .lineLimit(1)
                    .truncationMode(.head)
                    .help(value ?? "")
            }
            Spacer(minLength: 0)
            if let clear, value != nil { Button("Clear", action: clear).controlSize(.small) }
            Button("Choose…", action: choose).controlSize(.small)
        }
    }

    private func chooseFile() {
        let types = ["yml", "yaml"].compactMap { UTType(filenameExtension: $0) }
        if let path = openPanel(message: "Choose the compose file", directories: false, types: types, at: nil) { file = path }
    }

    private func chooseEnvFile() {
        if let path = openPanel(message: "Choose the env file, copied to stack.env", directories: false, types: [], at: nil) { envFile = path }
    }

    /// The CLI takes a folder under `work/` by its relative name and refuses
    /// anything else, so a folder outside it is sent whole for the CLI to refuse.
    private func chooseBuildFrom() {
        let work = store.project(named: projectName)?.workDir
        guard let path = openPanel(message: "Choose the folder under work/ its relative paths resolve against", directories: true, types: [], at: work) else { return }
        if let work, path.hasPrefix(work + "/") {
            buildFrom = String(path.dropFirst(work.count + 1))
        } else {
            buildFrom = path
        }
    }

    private func openPanel(message: String, directories: Bool, types: [UTType], at directory: String?) -> String? {
        let panel = NSOpenPanel()
        panel.canChooseFiles = !directories
        panel.canChooseDirectories = directories
        panel.allowsMultipleSelection = false
        panel.showsHiddenFiles = true
        panel.message = message
        if !types.isEmpty { panel.allowedContentTypes = types }
        if let directory { panel.directoryURL = URL(fileURLWithPath: directory, isDirectory: true) }
        // The menu-bar app has no window to be modal to (see FirstRunPanel).
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        return url.path
    }

    // MARK: - Review

    private var problemList: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("bardolier can’t host this file:").font(.caption.weight(.medium))
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(problems.enumerated()), id: \.offset) { _, item in
                        VStack(alignment: .leading, spacing: 1) {
                            Text("\(item.service.map { "\($0): " } ?? "")\(item.problem)").font(.caption2)
                            Text(item.fix).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 140)
        }
        .padding(.horizontal, 10)
    }

    @ViewBuilder
    private func planView(_ plan: Plan) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            switch plan {
            case .add(let output):
                workReads(output.workReads)
                Text("Ports are allocated when you add it.").font(.caption2).foregroundStyle(.secondary)
            case .update(let output):
                if output.diff.isEmpty {
                    Text("compose.yml is unchanged.").font(.caption2).foregroundStyle(.secondary)
                } else {
                    ScrollView([.vertical, .horizontal]) {
                        Text(output.diff)
                            .font(.caption2.monospaced())
                            .textSelection(.enabled)
                            .fixedSize()
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 160)
                    .background(RoundedRectangle(cornerRadius: 4).fill(Color.secondary.opacity(0.08)))
                }
                if output.envReplaced {
                    Text("stack.env will be replaced.").font(.caption2).foregroundStyle(.orange)
                }
                workReads(output.workReads)
                if !output.ports.isEmpty {
                    Text("Kept ports: " + output.ports.map { "\($0.service) \(String($0.hostPort))" }.joined(separator: ", "))
                        .font(.caption2)
                }
                if !output.releasedPorts.isEmpty {
                    Text("Released ports: " + output.releasedPorts.map(String.init).joined(separator: ", "))
                        .font(.caption2)
                }
            }
        }
        .padding(.horizontal, 10)
    }

    @ViewBuilder
    private func workReads(_ paths: [String]) -> some View {
        if !paths.isEmpty {
            Text("The agent can edit these, and the stack reads them:")
                .font(.caption2)
                .foregroundStyle(.orange)
            ForEach(paths, id: \.self) { path in
                Text(path).font(.caption2.monospaced()).lineLimit(1).truncationMode(.head).help(path)
            }
        }
    }

    // MARK: - Actions

    private var inputs: Inputs {
        Inputs(name: stackName, file: file, buildFrom: buildFrom, envFile: envFile)
    }

    private var stackName: String {
        switch mode {
        case .add: return name.trimmingCharacters(in: .whitespaces)
        case .update(let stack): return stack
        }
    }

    private var currentReview: Review? {
        guard let review, review.inputs == inputs else { return nil }
        return review
    }

    private var canReview: Bool {
        !store.isBusy && !store.isDegraded && !stackName.isEmpty && file != nil
    }

    private var canCommit: Bool {
        canReview && problems.isEmpty && currentReview?.sha256 != nil
    }

    private func runReview() async {
        guard let file else { return }
        let reviewed = inputs
        review = nil
        problems = []
        changedNotice = false
        let plan: Plan?
        switch mode {
        case .add:
            plan = await store.stackAddPreview(project: projectName, name: reviewed.name, file: file, projectDir: buildFrom, envFile: envFile)
                .map(Plan.add)
        case .update(let stack):
            plan = await store.stackUpdatePreview(project: projectName, name: stack, file: file, envFile: envFile)
                .map(Plan.update)
        }
        if let plan {
            review = Review(inputs: reviewed, plan: plan)
        } else if let error = store.lastError, !error.stackProblems.isEmpty {
            problems = error.stackProblems
            store.clearError()
        }
    }

    private func commit() async {
        guard let file, let expect = currentReview?.sha256 else { return }
        let done: Bool
        switch mode {
        case .add:
            done = await store.stackAdd(project: projectName, name: stackName, file: file, projectDir: buildFrom, envFile: envFile, expect: expect)
        case .update(let stack):
            done = await store.stackUpdate(project: projectName, name: stack, file: file, envFile: envFile, expect: expect)
        }
        if done {
            back()
        } else if store.lastError?.code == .stackChanged {
            // Back to Review: the bytes on disk are no longer the ones shown.
            review = nil
            changedNotice = true
            store.clearError()
        }
    }

    // MARK: - Copy

    private var title: String {
        switch mode {
        case .add: return "Add stack to \(projectName)"
        case .update(let stack): return "Update stack \(stack)"
        }
    }

    private var confirmLabel: String {
        if case .add = mode { return "Add" }
        return "Replace"
    }

    private var confirmHelp: String {
        if case .add = mode { return "Store the reviewed file and allocate its ports." }
        return "Replace the stored file with the reviewed one."
    }
}
