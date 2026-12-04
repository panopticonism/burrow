# --- build: static musl binary ---
# The compiler always runs natively ($BUILDPLATFORM) and cross-compiles for the image's platform, so a
# multi-arch release build never runs under emulation. Burrow's dependencies are pure Rust, and the
# other architecture's musl target links with Rust's bundled linker, so no C cross-toolchain is needed.
FROM --platform=$BUILDPLATFORM rust:1-alpine AS build
ARG TARGETARCH
RUN apk add --no-cache musl-dev gzip
RUN case "${TARGETARCH:-$(uname -m)}" in \
      amd64|x86_64) t=x86_64-unknown-linux-musl ;; \
      arm64|aarch64) t=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
    esac \
 && echo "$t" > /target && rustup target add "$t" \
 && if [ "$t" != "$(rustc -vV | sed -n 's/^host: //p')" ]; then \
      printf '[target.%s]\nlinker = "rust-lld"\n' "$t" >> "$CARGO_HOME/config.toml"; \
    fi
WORKDIR /src

# Cache dependencies separately from the app code.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
 && cargo build --release --locked --target "$(cat /target)" \
 && rm -rf src

COPY src src
COPY web web
COPY build.rs build.rs
RUN touch src/main.rs && cargo build --release --locked --target "$(cat /target)" \
 && cp "target/$(cat /target)/release/burrow" /burrow \
 && mkdir -p /out/notes

# --- runtime: just the binary ---
FROM scratch
COPY --from=build /burrow /burrow
COPY --from=build --chown=1000:1000 /out/notes /notes
ENV BURROW_ADDR=0.0.0.0:8080 \
    BURROW_NOTES_DIR=/notes
USER 1000:1000
VOLUME /notes
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/burrow", "healthcheck"]
ENTRYPOINT ["/burrow"]
