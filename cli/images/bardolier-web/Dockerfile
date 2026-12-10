# bardolier-web — base image for the `web` and `library` archetypes (cli-spec.md §4.3).
#
# Built by `bardolier build`, which passes HOST_UID/HOST_GID so that everything the
# container writes into the bind-mounted /work is owned by the Mac user. Without
# that, every file the agent creates would come back root-owned on the host.
#
# Deliberately toolchain-only: services (Postgres, Redis, …) are SHARED official
# images attached per project, never baked in here (CLAUDE.md, disk frugality).

ARG NODE_VERSION=26
FROM node:${NODE_VERSION}-trixie-slim

# 501:20 is the macOS default (first user, `staff`) — the common case, and only
# a default: `bardolier build` always passes the real values.
ARG HOST_UID=501
ARG HOST_GID=20
ARG USERNAME=dev

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    npm_config_fund=false \
    npm_config_audit=false

# The agent's working kit: git for history, ripgrep for search, curl/ca-certs for
# the network, tini so `docker exec`-spawned processes get reaped, make because
# most repos ship a Makefile. `env.md` lists this block, read from here.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      jq \
      less \
      make \
      openssh-client \
      procps \
      ripgrep \
      tini \
      unzip \
      zip \
      zsh \
    && rm -rf /var/lib/apt/lists/*

# zsh with oh-my-zsh as the interactive shell (`bardolier shell` prefers it, falls
# back to bash). Installed under /usr/local/share, NOT $HOME: $HOME is a bind mount
# that masks anything the image put there. Pinned to a commit and checksum-verified,
# like uv. The config is global (/etc/zsh/zshrc) so a project's own ~/.zshrc still
# runs after it and can override. No auto-update (the install dir is root-owned and
# the prompt gets in the way); the cache and history live under $HOME, so they
# survive `down`. /etc/zsh/zshenv creates an empty ~/.zshrc so a fresh home does
# not trigger zsh-newuser-install's first-run menu.
ARG OHMYZSH_COMMIT=964ddf789b022b6958b27d02d7fa54f552de21e9
ARG OHMYZSH_SHA256=89ccb57b3328f0df303d557bef54cc7d0efb6f22f016552943ef3e15273e0588
RUN set -eux; \
    tmp="$(mktemp -d)"; \
    curl -fsSL -o "${tmp}/omz.tgz" "https://github.com/ohmyzsh/ohmyzsh/archive/${OHMYZSH_COMMIT}.tar.gz"; \
    echo "${OHMYZSH_SHA256}  ${tmp}/omz.tgz" | sha256sum -c -; \
    mkdir -p /usr/local/share/oh-my-zsh; \
    tar -xzf "${tmp}/omz.tgz" -C /usr/local/share/oh-my-zsh --strip-components=1; \
    chmod -R go-w /usr/local/share/oh-my-zsh; \
    rm -rf "${tmp}"; \
    { \
      echo 'export ZSH=/usr/local/share/oh-my-zsh'; \
      echo 'ZSH_THEME=robbyrussell'; \
      echo 'plugins=(git)'; \
      echo 'DISABLE_AUTO_UPDATE=true'; \
      echo 'ZSH_CACHE_DIR=$HOME/.cache/oh-my-zsh'; \
      echo 'ZSH_COMPDUMP=$ZSH_CACHE_DIR/.zcompdump'; \
      echo 'mkdir -p "$ZSH_CACHE_DIR/completions"'; \
      echo 'HISTFILE=$HOME/.zsh_history; HISTSIZE=10000; SAVEHIST=10000'; \
      echo 'source $ZSH/oh-my-zsh.sh'; \
    } > /etc/zsh/zshrc; \
    { \
      echo 'if [[ $- == *i* && ! -e "$HOME/.zshrc" ]]; then : > "$HOME/.zshrc"; fi'; \
    } > /etc/zsh/zshenv

# Claude Code — the agent this whole yard exists to host.
#
# Installed as the pinned standalone binary rather than through npm, because two
# of the three base images have no Node and one mechanism for all three beats
# three. It lands in /usr/local/bin, NOT the installer's default
# `$HOME/.local/bin`: $HOME is a bind mount from the project's own `home/`
# directory (below), which masks whatever the image put there — an install
# under $HOME would simply not exist at runtime.
#
# Checksum-verified against the publisher's manifest for whatever version it
# installs — but unlike the toolchain, NOT pinned: `bardolier build` passes the current release as an exact X.Y.Z, so the
# cache misses exactly when one is new, and `bardolier update` rebuilds with it
# (phase 41). Claude Code and OS packages are the two things in here that float,
# and only when the owner runs `update`; every toolchain stays a fixed ARG.
# `--claude-code-version <X.Y.Z>` pins an exact release (e.g. to bisect a
# regression). The literal default below is reached only by a `docker build`
# that bypasses bardolier. DISABLE_AUTOUPDATER keeps the agent from installing
# its own copy into $HOME, where it would survive rebuilds and shadow this one.
ARG CLAUDE_CODE_VERSION=2.1.247
ENV DISABLE_AUTOUPDATER=1
ARG TARGETARCH
RUN set -eux; \
    base="https://downloads.claude.ai/claude-code-releases"; \
    case "${TARGETARCH}" in \
      amd64) platform="linux-x64" ;; \
      arm64) platform="linux-arm64" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    version="${CLAUDE_CODE_VERSION}"; \
    if [ "${version}" = "latest" ]; then version="$(curl -fsSL "${base}/latest")"; fi; \
    checksum="$(curl -fsSL "${base}/${version}/manifest.json" | jq -r ".platforms[\"${platform}\"].checksum")"; \
    case "${checksum}" in [0-9a-f][0-9a-f]*) ;; *) echo "no checksum for ${platform} at ${version}" >&2; exit 1 ;; esac; \
    curl -fsSL -o /usr/local/bin/claude "${base}/${version}/${platform}/claude"; \
    echo "${checksum}  /usr/local/bin/claude" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/claude; \
    CLAUDE_CONFIG_DIR=/tmp/claude-build claude --version; \
    rm -rf /tmp/claude-build

# uv — the Python toolchain this archetype's projects need for a Python API
# alongside their React frontend (docs/development/phases/11-python-web-toolchain.md). It
# manages Python installs itself, so there is no separate `apt-get install
# python3`. Pinned and checksum-verified against the release's own `.sha256`
# sidecar, like the Claude Code binary above.
ARG UV_VERSION=0.12.6
ARG TARGETARCH
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) target="x86_64-unknown-linux-gnu" ;; \
      arm64) target="aarch64-unknown-linux-gnu" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    tmp="$(mktemp -d)"; \
    asset="uv-${target}.tar.gz"; \
    base="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}"; \
    curl -fsSL -o "${tmp}/${asset}" "${base}/${asset}"; \
    curl -fsSL -o "${tmp}/${asset}.sha256" "${base}/${asset}.sha256"; \
    (cd "${tmp}" && sha256sum -c "${asset}.sha256"); \
    tar -xzf "${tmp}/${asset}" -C "${tmp}"; \
    install -m 0755 "$(find "${tmp}" -name uv -type f)" /usr/local/bin/uv; \
    install -m 0755 "$(find "${tmp}" -name uvx -type f)" /usr/local/bin/uvx; \
    rm -rf "${tmp}"; \
    uv --version

# `-o` (non-unique) matters: the node image already ships uid/gid 1000, and macOS
# gid 20 collides with Debian's `dialout`. Sharing an id is fine and is exactly
# what makes the bind mount line up; refusing to would break the whole point.
RUN set -eux; \
    if ! getent group "${HOST_GID}" >/dev/null; then groupadd -o -g "${HOST_GID}" "${USERNAME}"; fi; \
    if ! getent passwd "${HOST_UID}" >/dev/null; then \
      useradd -o -u "${HOST_UID}" -g "${HOST_GID}" -m -s /bin/zsh "${USERNAME}"; \
    fi; \
    home="$(getent passwd "${HOST_UID}" | cut -d: -f6)"; \
    mkdir -p "${home}" /work /cache/uv/python; \
    chown -R "${HOST_UID}:${HOST_GID}" "${home}" /work /cache

# uv's downloaded wheels — and the Python interpreters `uv python install` pulls
# down — are rebuildable and identical across projects (cli/src/images.ts,
# IMAGE_CACHE): they belong once,
# on the internal disk, not per-project on the SSD. `bardolier up` creates this as a
# named volume and the generated compose file mounts it at ONE path (IMAGE_CACHE
# is one volume per image), so the Python install dir is a subdirectory of the
# wheel cache rather than a second mount. Owned by the host user in the image:
# Docker seeds a new named volume from the image directory and there is no sudo
# in here to fix it afterwards. NOT under /work: that path is the project's own.
ENV UV_CACHE_DIR=/cache/uv
ENV UV_PYTHON_INSTALL_DIR=/cache/uv/python

# Global npm installs go somewhere the unprivileged user owns, so `npm i -g`
# works in the container without sudo.
ENV NPM_CONFIG_PREFIX=/usr/local/npm-global
ENV PATH=${NPM_CONFIG_PREFIX}/bin:$PATH

# Corepack, which Node 26 no longer bundles: its shims in the npm-global prefix let
# a project's `packageManager` field pick pnpm or yarn. Downloads go to $HOME, so
# they survive `down`; no prompt, so an unattended agent never stalls on one.
ARG COREPACK_VERSION=0.37.0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN set -eux; \
    mkdir -p ${NPM_CONFIG_PREFIX}; \
    npm install -g "corepack@${COREPACK_VERSION}"; \
    corepack enable; \
    chown -R "${HOST_UID}:${HOST_GID}" ${NPM_CONFIG_PREFIX}; \
    rm -rf /root/.npm

# Playwright + headless Chromium for browser testing. Chromium lives in the image
# (/opt/ms-playwright, outside $HOME and /cache), because its system libraries must
# be apt-installed as root and there is no sudo at runtime. A project's own
# `@playwright/test` must pin THIS version, or it looks for a browser revision that
# is not installed (the dev user owns the directory, so a mismatched project can
# still `playwright install` its own revision). Chromium only: firefox/webkit are ~400MB more on every web image.
ARG PLAYWRIGHT_VERSION=1.65.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN set -eux; \
    npm install -g "playwright@${PLAYWRIGHT_VERSION}"; \
    playwright install --with-deps chromium; \
    apt-get update; apt-get install -y --no-install-recommends xauth; \
    chown -R "${HOST_UID}:${HOST_GID}" "${PLAYWRIGHT_BROWSERS_PATH}" "${NPM_CONFIG_PREFIX}"; \
    rm -rf /var/lib/apt/lists/* /root/.npm

# The PGDG apt source, so `deps add <p> postgresql-client-18` reaches a newer
# client than the distribution's. Nothing is installed from it here. The key must
# match the fingerprint postgresql.org publishes, and signed-by trusts it for this
# source only. gnupg is needed just for that check.
RUN set -eux; \
    fingerprint=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8; \
    apt-get update; apt-get install -y --no-install-recommends gnupg; \
    curl -fsSL -o /usr/share/keyrings/pgdg.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc; \
    export GNUPGHOME="$(mktemp -d)"; \
    got="$(gpg --show-keys --with-colons /usr/share/keyrings/pgdg.asc | awk -F: '$1 == "pub" { p = 1; next } $1 == "fpr" && p { print $10; p = 0 }')"; \
    [ "${got}" = "${fingerprint}" ] || { echo "PGDG key fingerprint is '${got}', expected ${fingerprint}" >&2; exit 1; }; \
    rm -rf "${GNUPGHOME}"; \
    . /etc/os-release; \
    printf '%s\n' 'Types: deb' 'URIs: https://apt.postgresql.org/pub/repos/apt' \
      "Suites: ${VERSION_CODENAME}-pgdg" 'Components: main' 'Signed-By: /usr/share/keyrings/pgdg.asc' \
      > /etc/apt/sources.list.d/pgdg.sources; \
    apt-get purge -y --auto-remove gnupg; \
    rm -rf /var/lib/apt/lists/*

# A PERSISTENT HOME, at a path the compose file can name.
#
# `bardolier down` removes the container, so a home living in the container layer
# takes the shell history, the dotfiles and any `claude login` with it — the
# next `up` would start from nothing. So $HOME is the project's own `home/`
# directory, bind-mounted here (cli/src/layout.ts, images.ts CONTAINER_HOME) —
# per project, on the same disk as the project, and no Docker prune can take it.
#
# A FIXED path rather than the useradd-derived one, for the same reason
# /cache/uv is: HOST_UID may collide with a user the base image already
# ships, which moves ~, and compose cannot mount anything at a path it cannot
# predict. Claude Code's config dir then falls under it as $HOME/.claude, which
# is what makes `claude --continue` resume THIS project rather than whichever
# container last ran — every dev container has the same working dir, /work, so
# a shared config dir would file every project's sessions in one bucket.
#
# The mkdir/chown below seeds nothing — a bind mount masks the image's own
# directory rather than being copied from it. It is here for the mount POINT,
# for /state itself, and for running this image with no mount at all. The
# mounted directory's ownership comes from the host, where `new` and every `up`
# create it as the Mac user (cli/src/layout.ts) precisely so Docker does not
# create it as root; there is no sudo in here to fix it afterwards.
ENV HOME=/state/home
# Last, so the image's own tools (claude above all) win over a stale copy in home.
ENV PATH=${PATH}:${HOME}/.local/bin
# The passwd entry moves too: ssh expands `~` from getpwuid, not $HOME, so a
# key left at $HOME/.ssh is invisible to it while pw_dir is the useradd default.
RUN mkdir -p /state/home && chown -R "${HOST_UID}:${HOST_GID}" /state \
 && usermod -d /state/home "$(getent passwd "${HOST_UID}" | cut -d: -f1)"

# The owner's Claude Code status line (phase 51). Outside $HOME, which is a bind
# mount; `up` points each project's settings at it. Late, so an edit rebuilds little.
COPY --chmod=0755 statusline.sh /usr/local/share/bardolier/statusline.sh

USER ${HOST_UID}:${HOST_GID}
WORKDIR /work

# The compose file overrides this with `sleep infinity` — the dev container is
# something to exec into, not a service. Kept here so the image is runnable alone.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
