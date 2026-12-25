# Build from the repo root: docker build -f examples/axum/Dockerfile .
FROM rust:1-trixie AS build
WORKDIR /src
COPY rust rust
COPY examples/axum examples/axum
RUN cargo build --release --locked --manifest-path examples/axum/Cargo.toml

FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=build /src/examples/axum/target/release/longshore-example-axum /app
EXPOSE 8080
ENTRYPOINT ["/app"]
