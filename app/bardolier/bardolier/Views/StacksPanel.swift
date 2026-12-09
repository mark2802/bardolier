//
//  StacksPanel.swift
//  Bardolier
//
//  A project's hosted compose stacks (app-spec.md §6.1, cli-spec.md §6 Stacks).
//
//  Every control here is one CLI call, every state is `status`'s, and a
//  disabled control says which container is in the way. Adding and updating
//  go through `StackFormPanel`'s review (phase 46).
//

import SwiftUI

struct StacksPanel: View {
    @EnvironmentObject private var store: BardolierStore

    var projectName: String
    var back: () -> Void

    @State private var confirmation: ConfirmationRequest?
    @State private var form: StackFormPanel.Mode?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let form {
                StackFormPanel(projectName: projectName, mode: form) { self.form = nil }
            } else if let confirmation {
                ConfirmationPanel(request: confirmation) { self.confirmation = nil }
            } else {
                PanelHeader(title: "\(projectName) stacks", back: back)
                content
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if let project = store.project(named: projectName), !project.stackList.isEmpty {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(project.stackList) { stack in
                        row(for: stack, in: project)
                    }
                }
                .padding(.horizontal, 10)
            }
            .frame(maxHeight: 320)
        } else {
            Text("This project has no stacks.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(10)
        }

        Button("Add stack…") { form = .add }
            .controlSize(.small)
            .disabled(store.isBusy || store.isDegraded)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)

        if let error = store.lastError {
            ErrorBanner(failure: error) { store.clearError() }
                .padding(.bottom, 6)
        }
        if let notice = store.notice {
            NoticeBanner(text: notice) { store.clearNotice() }
                .padding(.bottom, 6)
        }
    }

    private func row(for stack: ProjectStack, in project: BardolierProject) -> some View {
        let canMutate = !store.isBusy && !store.isDegraded

        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Circle()
                    .fill(dotColor(stack.state))
                    .frame(width: 8, height: 8)
                    .help(stateHelp(stack))
                Text(stack.name).font(.callout.weight(.medium))
                Text(stack.state.rawValue).font(.caption2).foregroundStyle(.secondary)
                if stack.linked {
                    Text("linked")
                        .font(.caption2)
                        .padding(.horizontal, 4)
                        .background(Capsule().fill(Color.accentColor.opacity(0.15)))
                        .help("Shares a network with \(projectName)’s dev container, which reaches its services by name.")
                }
                Spacer(minLength: 0)
            }

            if stack.state == .partial, !stack.failedServices.isEmpty {
                Text("Not up: \(stack.failedServices.joined(separator: ", "))")
                    .font(.caption2)
                    .foregroundStyle(.orange)
            }

            // Copy controls stay enabled whatever the stack's state, like the
            // service rows (§6). Status gives a stack port no connection hint,
            // and the app composes none, so the port number is what is copied.
            ForEach(stack.ports) { port in
                CopyRow(value: String(port.hostPort), help: "Copy host port \(port.hostPort)") {
                    Text(port.service).font(.caption2)
                    Text(":\(String(port.hostPort)) → :\(String(port.containerPort))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 6) {
                if stack.state.isUp {
                    Button("Stop") { Task { await store.stackDown(project: projectName, stack: stack.name) } }
                        .disabled(!canMutate)
                } else {
                    Button("Start") { Task { await store.stackUp(project: projectName, stack: stack.name) } }
                        .disabled(!canMutate)
                }

                Button("Update…") { form = .update(stack: stack.name) }
                    .disabled(!canMutate || stack.state.isUp)
                    .help(stack.state.isUp ? "Stop \(stack.name) to update it." : "Review a new compose file and replace this one.")

                let linkReason = linkBlockedReason(stack, in: project)
                Button(stack.linked ? "Unlink" : "Link") {
                    Task { await store.stackLink(project: projectName, stack: stack.name, off: stack.linked) }
                }
                .disabled(!canMutate || linkReason != nil)
                .help(linkReason ?? (stack.linked
                    ? "Give the stack its own network again."
                    : "Let \(projectName)’s dev container reach this stack’s services by name. Not isolation either way."))

                let removeReason = removeBlockedReason(stack, in: project)
                Button("Remove…", role: .destructive) {
                    confirmation = removeConfirmation(stack)
                }
                .disabled(!canMutate || removeReason != nil)
                .help(removeReason ?? "Take the stack out of Docker and release its ports.")
            }
            .controlSize(.small)
        }
        .padding(.vertical, 4)
    }

    // MARK: - Reasons (the CLI's preconditions, said before the click)

    /// `stack link` is refused while either side runs; the change applies at
    /// the next start of each.
    private func linkBlockedReason(_ stack: ProjectStack, in project: BardolierProject) -> String? {
        if stack.state.isUp { return "Stop stack \(stack.name) to change the link; it applies at the next start." }
        if project.state.isUp { return "Stop \(projectName) to change the link; it applies at the next start." }
        return nil
    }

    /// A linked stack's network is held by the dev container.
    private func removeBlockedReason(_ stack: ProjectStack, in project: BardolierProject) -> String? {
        stack.linked && project.state.isUp ? "Stop \(projectName) to remove a linked stack; its container holds the shared network." : nil
    }

    private func removeConfirmation(_ stack: ProjectStack) -> ConfirmationRequest {
        ConfirmationRequest(
            title: "Remove stack \(stack.name) from \(projectName)?",
            detail: "It is stopped, its images are removed where nothing else uses them, and its ports are released. "
                + "Its data is KEPT — it appears under Reclaim disk until you delete it.",
            confirmLabel: "Remove",
            toggleLabel: nil,
            perform: { _ in
                Task { await store.stackRemove(project: projectName, stack: stack.name) }
            }
        )
    }

    private func dotColor(_ state: StackState) -> Color {
        switch state {
        case .running: return .green
        case .partial: return .orange
        default: return Color.secondary.opacity(0.5)
        }
    }

    private func stateHelp(_ stack: ProjectStack) -> String {
        stack.failedServices.isEmpty ? stack.state.rawValue : "partial — failed: \(stack.failedServices.joined(separator: ", "))"
    }
}
