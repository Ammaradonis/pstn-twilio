# FreeSWITCH image for the pstn-twilio softphone platform.
#
# ---------------------------------------------------------------------------
# Why this is built rather than pulled
# ---------------------------------------------------------------------------
#   * `signalwire/freeswitch` does **not** exist on Docker Hub (HTTP 404). The only
#     SignalWire-published image is `signalwire/freeswitch-public-base`, a build base.
#   * The in-tree `docker/` directory claims to be official but is `FROM debian:jessie`,
#     targets 1.6 and pulls from a dead repository.
#   * A third-party community image is an unaudited supply chain on a host that holds SIP
#     credentials.
#
# ---------------------------------------------------------------------------
# Why 1.11.4 specifically
# ---------------------------------------------------------------------------
#   * 1.11.x is the current GA branch (1.10.12 is the last 1.10).
#   * DTLS client-certificate verification against the SDP fingerprint — the control that
#     stops a man-in-the-middle on the media path — landed only in **1.11.2**.
#
# ---------------------------------------------------------------------------
# Why the two dependency libraries are built from source here
# ---------------------------------------------------------------------------
# This is the least obvious part of the file, and getting it wrong cost two failed builds.
#
# FreeSWITCH **1.10** vendored spandsp and sofia-sip as git submodules under `libs/`.
# FreeSWITCH **1.11.4** has NO `.gitmodules` at all: `libs/` contains only apr, esl,
# libteletone, srtp, libvpx, libyuv, stb and xmlrpc-c. spandsp and sofia-sip must therefore
# come from the system — and no Debian or Ubuntu release packages a spandsp new enough:
# every one of buster, bullseye, bookworm, trixie, forky and sid ships `spandsp 0.0.6`,
# while FreeSWITCH 1.11 requires `spandsp >= 3.1.1`.
#
# So both are built from the upstream FreeSWITCH forks and installed to /usr/local, which is
# exactly what upstream CI does. The failure mode if you skip this is a `configure` abort
# that says "no usable spandsp" and mentions nothing about versions.
#
# ---------------------------------------------------------------------------
# Build (from infra/freeswitch)
# ---------------------------------------------------------------------------
#   docker build -t pstn-softphone/freeswitch:1.11.4 --build-arg FREESWITCH_VERSION=v1.11.4 .

ARG DEBIAN_RELEASE=bookworm

# ---------------------------------------------------------------------------
# Stage 1 — toolchain and the two external libraries
# ---------------------------------------------------------------------------
FROM debian:${DEBIAN_RELEASE}-slim AS deps

ARG DEBIAN_FRONTEND=noninteractive
ARG BUILD_JOBS=2
ARG SPANDSP_REF=master
ARG SOFIA_SIP_REF=master

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential autoconf automake libtool libtool-bin pkg-config cmake \
      git ca-certificates python3 perl nasm yasm \
      libssl-dev libcurl4-openssl-dev libpcre3-dev \
      libspeexdsp-dev libspeex-dev libedit-dev libsqlite3-dev \
      libopus-dev libsndfile1-dev libldns-dev libncurses-dev \
      libminiupnpc-dev libnatpmp-dev \
      libtiff-dev libjpeg-dev libglib2.0-dev \
      uuid-dev zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*

# `libtool` and `libtool-bin` are BOTH required: the Debian `libtool` package ships the m4
# macros and `libtoolize`, while the `libtool` *executable* is in `libtool-bin`. FreeSWITCH's
# `build-requirements` runs `libtool --version` and aborts with "libtool not found" when only
# the first is present.
RUN libtool --version >/dev/null && libtoolize --version >/dev/null && echo "libtool: ok"

# spandsp 3.x — DTMF detection, tone generation, fax. Installs `spandsp.pc`, which is what
# FreeSWITCH's configure actually tests for (`pkg-config spandsp >= 3.1.1`).
RUN mkdir -p /src \
 && cd /src \
 && git clone --depth 1 --branch ${SPANDSP_REF} https://github.com/freeswitch/spandsp.git \
 && cd spandsp \
 && ./bootstrap.sh \
 && ./configure --prefix=/usr/local \
 && make -j"${BUILD_JOBS}" \
 && make install \
 && ldconfig \
 && pkg-config --modversion spandsp

# sofia-sip — the SIP stack mod_sofia is built on.
RUN mkdir -p /src \
 && cd /src \
 && git clone --depth 1 --branch ${SOFIA_SIP_REF} https://github.com/freeswitch/sofia-sip.git \
 && cd sofia-sip \
 && ./bootstrap.sh \
 && ./configure --prefix=/usr/local \
 && make -j"${BUILD_JOBS}" \
 && make install \
 && ldconfig

# ---------------------------------------------------------------------------
# Stage 2 — FreeSWITCH
# ---------------------------------------------------------------------------
FROM deps AS build

ARG FREESWITCH_VERSION=v1.11.4
ARG BUILD_JOBS=2

COPY modules.build.conf /src/modules.conf

RUN git clone --depth 1 --branch ${FREESWITCH_VERSION} \
      https://github.com/signalwire/freeswitch.git /src/freeswitch

RUN cd /src/freeswitch \
 && cp /src/modules.conf ./modules.conf \
 && ./bootstrap.sh -j \
 && PKG_CONFIG_PATH=/usr/local/lib/pkgconfig \
    CPPFLAGS="-I/usr/local/include" \
    LDFLAGS="-L/usr/local/lib" \
    ./configure --prefix=/usr/local/freeswitch --disable-dependency-tracking \
 && make -j"${BUILD_JOBS}" \
 && make install

# NOTE ON ORDERING — this cost a failed build and is not obvious.
#
# `modules.conf` MUST be in place BEFORE `./configure`, not after it. configure reads that file
# to decide which module-specific dependencies are REQUIRED, so copying it afterwards makes
# configure evaluate the source tree's DEFAULT module list instead. That default list includes
# mod_verto (which hard-requires libks) and mod_upnp (which requires miniupnpc), so the build
# aborts on a dependency for modules this image does not even ship:
#
#     configure: error: You need to either install libks2 or libks or disable mod_verto
#
# With modules.conf first, configure only requires what is actually built — which is also why
# the spandsp/miniupnpc requirements appeared at all during the earlier attempts.

# Fail the build loudly if a module the configuration loads was not produced, rather than
# discovering it as a silent "[ERR] module not found" at first start — and assert that the two
# module lists agree, so they cannot drift.
COPY conf/autoload_configs/modules.conf.xml /src/modules.runtime.xml
RUN set -eu; \
    MODDIR=/usr/local/freeswitch/lib/freeswitch/mod; \
    missing=0; \
    for m in $(sed -e 's|#.*||' -e 's|^.*/||' /src/modules.conf | grep -v '^$'); do \
      if [ ! -f "$MODDIR/${m}.so" ]; then echo "MISSING MODULE: ${m}"; missing=1; fi; \
    done; \
    if [ "$missing" = "1" ]; then exit 1; fi; \
    built=$(sed -e 's|#.*||' -e 's|^.*/||' /src/modules.conf | grep -v '^$' | sort); \
    loaded=$(grep -oP 'load module="\K[^"]+' /src/modules.runtime.xml | sort); \
    if [ "$built" != "$loaded" ]; then \
      echo "MODULE LIST MISMATCH between modules.build.conf and modules.conf.xml" >&2; \
      printf '%s\n' "--- built ---" "$built" "--- loaded ---" "$loaded" >&2; \
      exit 1; \
    fi; \
    echo "all $(echo "$built" | wc -l) modules built in $MODDIR, and the build and runtime lists agree"

# NOTE: modules install to `${prefix}/lib/freeswitch/mod`, NOT `${prefix}/mod`. Checking the
# wrong path makes a perfectly good build report every module as missing — which is exactly
# how this step first failed.

# ---------------------------------------------------------------------------
# Stage 3 — runtime
# ---------------------------------------------------------------------------
FROM debian:${DEBIAN_RELEASE}-slim AS runtime

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      libssl3 libcurl4 libpcre3 libspeexdsp1 libspeex1 libedit2 libsqlite3-0 \
      libopus0 libsndfile1 libldns3 libncurses6 zlib1g libuuid1 \
      libminiupnpc17 libnatpmp1 \
      libtiff6 libjpeg62-turbo libglib2.0-0 \
      ca-certificates curl tini procps iproute2 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 freeswitch \
    && useradd --system --uid 10001 --gid freeswitch --home /var/lib/freeswitch freeswitch

# FreeSWITCH plus the two libraries built above, which nothing packages.
COPY --from=build /usr/local/freeswitch /usr/local/freeswitch
# The whole of /usr/local/lib, rather than naming individual SONAMEs. Naming them is a guess
# that goes stale: spandsp installs `libspandsp.so.4`, not `.so.3`, and a wrong guess fails the
# build with `COPY failed: file does not exist`, which says nothing about versions.
COPY --from=build /usr/local/lib /usr/local/lib
RUN find /usr/local/lib -name '*.a' -delete \
 && find /usr/local/lib -name '*.la' -delete \
 && ldconfig \
 && ldd /usr/local/freeswitch/lib/freeswitch/mod/mod_sofia.so | grep -q 'not found' && exit 1 || true \
 && ldd /usr/local/freeswitch/lib/freeswitch/mod/mod_spandsp.so | grep -q 'not found' && exit 1 || true \
 && ldd /usr/local/freeswitch/lib/freeswitch/mod/mod_xml_curl.so | grep -q 'not found' && exit 1 || true \
 && echo "all module dependencies resolve"

# Configuration is mounted at runtime, never baked, so the image is environment-agnostic and
# contains no address and no secret.
RUN mkdir -p /etc/freeswitch /var/lib/freeswitch/db /var/lib/freeswitch/log \
             /var/lib/freeswitch/recordings /var/lib/freeswitch/storage \
             /var/lib/freeswitch/spool/recordings \
    && chown -R freeswitch:freeswitch /var/lib/freeswitch \
    && chmod 0750 /var/lib/freeswitch

VOLUME ["/var/lib/freeswitch/spool"]

# 7443/tcp         SIP over WSS — the only browser signalling port.
# 5070             loopback-only SIP for local diagnostics. Not in the firewall.
# 5060             carrier SIP, firewalled to verified carrier sources only.
# 16384-16584/udp  RTP, a narrow reviewable window.
# 8021 is deliberately NOT exposed: the Event Socket binds loopback inside the container and
# is reached only by the bridge, which shares its network namespace.
EXPOSE 7443/tcp 5070/udp 5060/udp 5060/tcp 16384-16584/udp

# `COPY --chmod` requires BuildKit. The chmod is done in a RUN instead so the image builds
# identically with the classic builder and with BuildKit — which matters because the classic
# builder is the fallback on a host without the buildx plugin.
COPY scripts/entrypoint.sh /usr/local/bin/freeswitch-entrypoint
COPY scripts/healthcheck.sh /usr/local/bin/freeswitch-healthcheck
RUN chmod 0755 /usr/local/bin/freeswitch-entrypoint /usr/local/bin/freeswitch-healthcheck \
 && sh -n /usr/local/bin/freeswitch-entrypoint \
 && sh -n /usr/local/bin/freeswitch-healthcheck \
 && echo "entrypoint and healthcheck are valid POSIX sh"

ENV PATH="/usr/local/freeswitch/bin:${PATH}" \
    LD_LIBRARY_PATH="/usr/local/lib" \
    FS_CONF_DIR=/etc/freeswitch \
    FS_LOG_DIR=/var/lib/freeswitch/log \
    FS_SPOOL_DIR=/var/lib/freeswitch/spool/recordings

HEALTHCHECK --interval=30s --timeout=6s --start-period=60s --retries=3 \
  CMD ["/usr/local/bin/freeswitch-healthcheck"]

# tini reaps the forked media processes; without it a long-running container accumulates
# zombies and eventually hits the PID limit.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/freeswitch-entrypoint"]
# -certs: where FreeSWITCH keeps `dtls-srtp.pem`, the self-signed DTLS certificate every
# WebRTC call needs (browsers check it by the SDP fingerprint, not by a CA). The build-prefix
# default, /usr/local/freeswitch/etc/freeswitch/tls, does not exist and is not writable by
# the `freeswitch` user, so without this every browser call fails with "FP FILE ERR!" and
# INCOMPATIBLE_DESTINATION. The entrypoint chowns /var/lib/freeswitch to that user, so
# FreeSWITCH can create the directory and generate (and later regenerate) the certificate.
CMD ["-nonat", "-nf", \
     "-conf", "/etc/freeswitch", \
     "-log", "/var/lib/freeswitch/log", \
     "-db", "/var/lib/freeswitch/db", \
     "-run", "/var/lib/freeswitch", \
     "-certs", "/var/lib/freeswitch/certs", \
     "-u", "freeswitch", "-g", "freeswitch"]
