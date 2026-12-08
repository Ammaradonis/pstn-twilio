# FreeSWITCH image for the SIGNALWIRE host only.
#
# Deliberately a separate recipe from infra/freeswitch/Dockerfile (the BulkVS host), so a
# change to one image can never ship to the other. The build knowledge is the same and is
# summarised here; the BulkVS Dockerfile has the long explanations.
#
#   * There is no official runnable FreeSWITCH image; it is built from source.
#   * 1.11.x: DTLS fingerprint verification of the browser leg landed in 1.11.2.
#   * spandsp >= 3.1.1 and sofia-sip are built from the FreeSWITCH forks (no distro ships
#     a new enough spandsp).
#   * libtool AND libtool-bin are both required.
#   * modules.conf must be in place BEFORE ./configure.
#   * Modules install to ${prefix}/lib/freeswitch/mod.
#
# Build (from infra/signalwire/freeswitch):
#   docker build -t pstn-signalwire/freeswitch:1.11.4 .

ARG DEBIAN_RELEASE=bookworm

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
      libtiff-dev libjpeg-dev libglib2.0-dev uuid-dev zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*
RUN libtool --version >/dev/null && libtoolize --version >/dev/null
RUN mkdir -p /src && cd /src \
 && git clone --depth 1 --branch ${SPANDSP_REF} https://github.com/freeswitch/spandsp.git \
 && cd spandsp && ./bootstrap.sh && ./configure --prefix=/usr/local \
 && make -j"${BUILD_JOBS}" && make install && ldconfig && pkg-config --modversion spandsp
RUN cd /src \
 && git clone --depth 1 --branch ${SOFIA_SIP_REF} https://github.com/freeswitch/sofia-sip.git \
 && cd sofia-sip && ./bootstrap.sh && ./configure --prefix=/usr/local \
 && make -j"${BUILD_JOBS}" && make install && ldconfig

FROM deps AS build
ARG FREESWITCH_VERSION=v1.11.4
ARG BUILD_JOBS=2
COPY modules.build.conf /src/modules.conf
RUN git clone --depth 1 --branch ${FREESWITCH_VERSION} https://github.com/signalwire/freeswitch.git /src/freeswitch
RUN cd /src/freeswitch \
 && cp /src/modules.conf ./modules.conf \
 && ./bootstrap.sh -j \
 && PKG_CONFIG_PATH=/usr/local/lib/pkgconfig CPPFLAGS="-I/usr/local/include" LDFLAGS="-L/usr/local/lib" \
    ./configure --prefix=/usr/local/freeswitch --disable-dependency-tracking \
 && make -j"${BUILD_JOBS}" && make install

# Every module the runtime loads must have been built, and the two lists must agree.
COPY conf/autoload_configs/modules.conf.xml /src/modules.runtime.xml
RUN set -eu; MODDIR=/usr/local/freeswitch/lib/freeswitch/mod; missing=0; \
    for m in $(sed -e 's|#.*||' -e 's|^.*/||' /src/modules.conf | grep -v '^$'); do \
      [ -f "$MODDIR/${m}.so" ] || { echo "MISSING MODULE: ${m}"; missing=1; }; \
    done; [ "$missing" = "0" ]; \
    built=$(sed -e 's|#.*||' -e 's|^.*/||' /src/modules.conf | grep -v '^$' | sort); \
    loaded=$(grep -oP 'load module="\K[^"]+' /src/modules.runtime.xml | sort); \
    [ "$built" = "$loaded" ] || { echo "MODULE LIST MISMATCH" >&2; exit 1; }; \
    echo "modules built and lists agree"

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
COPY --from=build /usr/local/freeswitch /usr/local/freeswitch
COPY --from=build /usr/local/lib /usr/local/lib
RUN find /usr/local/lib \( -name '*.a' -o -name '*.la' \) -delete && ldconfig \
 && for m in mod_sofia mod_xml_curl mod_json_cdr mod_spandsp; do \
      if ldd /usr/local/freeswitch/lib/freeswitch/mod/$m.so | grep -q 'not found'; then echo "unresolved: $m"; exit 1; fi; \
    done && echo "module dependencies resolve"
RUN mkdir -p /etc/freeswitch /var/lib/freeswitch/db /var/lib/freeswitch/log \
             /var/lib/freeswitch/cdr-undelivered /var/lib/freeswitch/temp \
    && chown -R freeswitch:freeswitch /var/lib/freeswitch && chmod 0750 /var/lib/freeswitch
# 7443/tcp WSS (browsers). 20000-20200/udp RTP. Nothing else is published: the carrier
# trunk is outbound TLS, and the Event Socket is loopback.
EXPOSE 7443/tcp 20000-20200/udp
COPY scripts/entrypoint.sh /usr/local/bin/signalwire-fs-entrypoint
COPY scripts/healthcheck.sh /usr/local/bin/signalwire-fs-healthcheck
RUN chmod 0755 /usr/local/bin/signalwire-fs-entrypoint /usr/local/bin/signalwire-fs-healthcheck \
 && sh -n /usr/local/bin/signalwire-fs-entrypoint && sh -n /usr/local/bin/signalwire-fs-healthcheck
ENV PATH="/usr/local/freeswitch/bin:${PATH}" LD_LIBRARY_PATH="/usr/local/lib" FS_CONF_DIR=/etc/freeswitch
HEALTHCHECK --interval=30s --timeout=6s --start-period=60s --retries=3 CMD ["/usr/local/bin/signalwire-fs-healthcheck"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/signalwire-fs-entrypoint"]
CMD ["-nonat", "-nf", "-conf", "/etc/freeswitch", "-log", "/var/lib/freeswitch/log", \
     "-db", "/var/lib/freeswitch/db", "-run", "/var/lib/freeswitch", \
     "-certs", "/var/lib/freeswitch/certs", "-u", "freeswitch", "-g", "freeswitch"]
