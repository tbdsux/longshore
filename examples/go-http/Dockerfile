# Build from the repo root: docker build -f examples/go-http/Dockerfile .
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go/go.mod go/go.sum go/
COPY examples/go-http/go.mod examples/go-http/go.sum examples/go-http/
RUN cd examples/go-http && go mod download
COPY go go
COPY examples/go-http examples/go-http
RUN cd examples/go-http && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /server .

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /server /server
EXPOSE 8080
ENTRYPOINT ["/server"]
