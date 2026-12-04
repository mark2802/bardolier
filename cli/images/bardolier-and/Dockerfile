# bardolier-and — base image for the `android` archetype (cli-spec.md §4.3).
#
# GRADLE BUILDS AND UNIT TESTS RUN HERE. The emulator does not: an AVD needs
# host virtualisation and a display, so instrumented tests are the human's job
# on the Mac (CLAUDE.md's boundary, and the seeded project CLAUDE.md says so to
# the agent inside). `adb` is deliberately NOT installed — see platform-tools
# below — so the boundary is a fact about the image, not just advice.
#
# Built by `bardolier build`, which passes HOST_UID/HOST_GID so that everything the
# container writes into the bind-mounted /work is owned by the Mac user.
#
# ARCHITECTURE: this image is pinned to linux/amd64 by `bardolier build` and by the
# generated compose file (cli/src/images.ts). Google publishes the Linux SDK
# build tools — aapt2 above all — for x86_64 ONLY; there is no linux-aarch64
# aapt2 in the SDK or on maven.google.com. On Apple Silicon Docker therefore
# runs this one image emulated, which is slower but actually works; a native
# arm64 image would fail at the first resource-compilation step of any app
# module. Do not "fix" the pin without checking that aapt2 ships for arm64.

ARG JAVA_VERSION=21
FROM eclipse-temurin:${JAVA_VERSION}-jdk-noble

# 501:20 is the macOS default (first user, `staff`) — the common case, and only
# a default: `bardolier build` always passes the real values.
ARG HOST_UID=501
ARG HOST_GID=20
ARG USERNAME=dev

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8

# The same working kit as bardolier-web, plus the archive tools the SDK needs.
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
# The standalone binary, not the npm package: there is no Node in this image.
# It lands in /usr/local/bin rather than the installer's default
# `$HOME/.local/bin`, because $HOME here is a per-project named volume (below)
# and anything the image leaves under $HOME is copied into it once per project.
#
# TARGETARCH resolves to amd64 here whatever the Mac is — this image is pinned
# linux/amd64 for aapt2's sake (see the header), so the x64 build is the right
# one and runs under the same emulation as everything else in here.
#
# Unlike every other pin here, not pinned: `bardolier build` and `update` pass
# the current release as X.Y.Z, still checksum-verified, and DISABLE_AUTOUPDATER
# keeps a self-installed copy out of $HOME (cli/images/bardolier-web/Dockerfile
# has the full case).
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

ENV ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    GRADLE_HOME=/opt/gradle

# The command-line tools, pinned by build number rather than `_latest` alone, so
# the same Dockerfile builds the same SDK tomorrow.
ARG ANDROID_CMDLINE_TOOLS=16111833
RUN set -eux; \
    tmp="$(mktemp -d)"; \
    curl -fsSL -o "${tmp}/tools.zip" \
      "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_CMDLINE_TOOLS}_latest.zip"; \
    mkdir -p "${ANDROID_HOME}/cmdline-tools"; \
    unzip -q "${tmp}/tools.zip" -d "${ANDROID_HOME}/cmdline-tools"; \
    mv "${ANDROID_HOME}/cmdline-tools/cmdline-tools" "${ANDROID_HOME}/cmdline-tools/latest"; \
    rm -rf "${tmp}"

ENV PATH=${ANDROID_HOME}/cmdline-tools/latest/bin:${GRADLE_HOME}/bin:$PATH

# platform-tools is NOT installed: it exists to talk to a device or emulator,
# both of which are host-side. Leaving it out keeps the image smaller and keeps
# `adb` from being something the agent in here can reach for.
ARG ANDROID_PLATFORM=android-36
ARG ANDROID_BUILD_TOOLS=36.0.0
RUN set -eux; \
    yes | sdkmanager --licenses >/dev/null; \
    sdkmanager --install "platforms;${ANDROID_PLATFORM}" "build-tools;${ANDROID_BUILD_TOOLS}" >/dev/null; \
    sdkmanager --list_installed

# A Gradle on PATH for projects without a wrapper. A project WITH a wrapper uses
# its own distribution, as it should — the wrapper's version is the project's
# business, not the image's.
ARG GRADLE_VERSION=9.7.1
RUN set -eux; \
    tmp="$(mktemp -d)"; \
    curl -fsSL -o "${tmp}/gradle.zip" "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip"; \
    unzip -q "${tmp}/gradle.zip" -d /opt; \
    mv "/opt/gradle-${GRADLE_VERSION}" "${GRADLE_HOME}"; \
    rm -rf "${tmp}"

# `-o` (non-unique) matters: macOS gid 20 collides with Debian/Ubuntu's
# `dialout`, and sharing an id is exactly what makes the bind mount line up.
#
# The SDK is chowned to the host user because Gradle installs missing packages
# into it (a project targeting another API level does this on first build);
# root-owned it would fail, and there is no sudo in here.
RUN set -eux; \
    if ! getent group "${HOST_GID}" >/dev/null; then groupadd -o -g "${HOST_GID}" "${USERNAME}"; fi; \
    if ! getent passwd "${HOST_UID}" >/dev/null; then \
      useradd -o -u "${HOST_UID}" -g "${HOST_GID}" -m -s /bin/zsh "${USERNAME}"; \
    fi; \
    home="$(getent passwd "${HOST_UID}" | cut -d: -f6)"; \
    mkdir -p "${home}" /work /cache/gradle; \
    chown -R "${HOST_UID}:${HOST_GID}" "${home}" /work /cache "${ANDROID_HOME}"

# Gradle's caches are large, rebuildable, and identical across projects — the
# Android Gradle Plugin and its transitive world are hundreds of megabytes that
# every project would otherwise download for itself, onto the SSD, which is the
# scarce disk. So /cache/gradle is a NAMED VOLUME shared by every bardolier-and
# container (cli/src/images.ts, IMAGE_CACHE): `bardolier up` creates it, the
# generated compose file mounts it, and nothing about it is the project's.
#
# It must exist in the image, owned by the host user: Docker seeds a new named
# volume from the image's directory, ownership included, and there is no sudo in
# here to fix it afterwards.
#
# NOT under /work: a path in the bind mount is a per-project copy on the SSD,
# and a path under $HOME cannot be named up front — HOST_UID may collide with a
# user the base image already has, which moves ~.
ENV GRADLE_USER_HOME=/cache/gradle

# A PERSISTENT HOME, at a path the compose file can name (cli/src/images.ts,
# CONTAINER_HOME) — the SAME argument as /cache/gradle above, but per project
# rather than shared: `bardolier down` removes the container, so a home in the
# container layer takes the shell history, the dotfiles and any `claude login`
# with it, and the next `up` starts from nothing.
#
# Claude Code's config dir falls under it as $HOME/.claude, per project, which
# is what makes `claude --continue` resume THIS project: every dev container has
# the same working dir, /work, so one shared config dir would file every
# project's sessions in a single bucket.
#
# Note this is /state, not /cache: what is under it is the user's, not
# rebuildable, and `delete --purge` is the only thing that removes it.
ENV HOME=/state/home
# The passwd entry moves too: ssh expands `~` from getpwuid, not $HOME, so a
# key left at $HOME/.ssh is invisible to it while pw_dir is the useradd default.
RUN mkdir -p /state/home && chown -R "${HOST_UID}:${HOST_GID}" /state \
 && usermod -d /state/home "$(getent passwd "${HOST_UID}" | cut -d: -f1)"

USER ${HOST_UID}:${HOST_GID}
WORKDIR /work

# The compose file overrides this with `sleep infinity` — the dev container is
# something to exec into, not a service. Kept here so the image is runnable alone.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
