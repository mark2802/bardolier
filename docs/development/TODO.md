# TODO

Work that's agreed but not scheduled yet. When one is picked up it becomes a phase spec and leaves this file.

## `stack link --network <name>`: link a tiered stack by one of its own networks

**Why:** `stack link` adds one link network to every service of a bardolier stack, which
flattens a stack that uses tiered networks. Letting the dev container join one network of the
stack's own instead (e.g. `data`) would keep the tiers. Raised by evhub (004 §1); evhub itself
doesn't need it, because its stack runs outside bardolier and phase 49 covers it.

**Scope:** decide whether `--network` replaces the link network or sits beside it. Note that
`stack add` refuses an external network today, and the stack's network is Compose-named
(`<stack project>_<net>`). The `linked` field in the manifest, §6 Stacks, §9 and `stack.ts`
all change.
