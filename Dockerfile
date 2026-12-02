# --- build: static musl binary ---
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev gzip
WORKDIR /src

# Cache dependencies separately from the app code.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
 && cargo build --release --locked \
 && rm -rf src

COPY src src
COPY web web
COPY build.rs build.rs
RUN touch src/main.rs && cargo build --release --locked \
 && mkdir -p /out/notes

# --- runtime: just the binary ---
FROM scratch
COPY --from=build /src/target/release/burrow /burrow
COPY --from=build --chown=1000:1000 /out/notes /notes
ENV BURROW_ADDR=0.0.0.0:8080 \
    BURROW_NOTES_DIR=/notes
USER 1000:1000
VOLUME /notes
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD ["/burrow", "healthcheck"]
ENTRYPOINT ["/burrow"]
