//go:build integration

package integration_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const postgresImage = "docker.io/library/postgres:17.12-alpine@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0"

type article struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

func TestPostgresArticleContract(t *testing.T) {
	module := filepath.Join("..", "..")
	scratchRoot := filepath.Join(module, ".ocf")
	if err := os.MkdirAll(scratchRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	scratch, err := os.MkdirTemp(scratchRoot, "test-postgres-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(scratch); err != nil {
			t.Error(err)
		}
	})
	binary, err := filepath.Abs(filepath.Join(scratch, "starter"))
	if err != nil {
		t.Fatal(err)
	}
	buildArgs := []string{"build", "-mod=readonly", "-race"}
	coverageDirectory := os.Getenv("OCF_GO_COVERDIR")
	if coverageDirectory != "" {
		buildArgs = append(buildArgs, "-cover", "-covermode=atomic")
	}
	build := exec.CommandContext(t.Context(), "go", append(buildArgs, "-o", binary, "./cmd/server")...)
	build.Dir = module
	mustSucceed(t, build)

	database := startDatabase(t)
	address := availableAddress(t)
	env := append(os.Environ(), "DATABASE_URL="+database.url, "OCF_ADDR="+address, "GOCOVERDIR="+coverageDirectory)
	for _, action := range []string{"migrate", "seed", "migrate", "seed"} {
		process := exec.CommandContext(t.Context(), binary, action)
		process.Env = env
		mustSucceed(t, process)
	}
	startServer(t, binary, env)

	endpoint := "http://" + address + "/api/articles"
	client := &http.Client{
		Transport: &http.Transport{DisableKeepAlives: true},
		Timeout:   12 * time.Second,
	}
	defer client.CloseIdleConnections()
	eventually(t, "article API", func(ctx context.Context) error {
		response, err := request(ctx, client, endpoint)
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if _, err := io.Copy(io.Discard, response.Body); err != nil {
			return err
		}
		if response.StatusCode != http.StatusOK {
			return fmt.Errorf("expected HTTP 200, got %d", response.StatusCode)
		}
		return nil
	})
	assertArticles(t, client, endpoint, article{"db-introduction", "Orange PostgreSQL article"})

	mustSucceed(t, database.docker(t.Context(), "exec", database.container, "psql", "-U", "ocf", "-d", "ocf",
		"-v", "ON_ERROR_STOP=1", "-c", "UPDATE articles SET title = 'Persisted title' WHERE id = 'db-introduction'"))
	assertArticles(t, client, endpoint, article{"db-introduction", "Persisted title"})

	database.stop(t.Context(), t)
	response, err := request(t.Context(), client, endpoint)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusServiceUnavailable || len(body) != 0 {
		t.Fatalf("expected an empty HTTP 503 response, got %d with %q", response.StatusCode, body)
	}
}

func mustSucceed(t *testing.T, process *exec.Cmd) string {
	t.Helper()
	output, err := process.CombinedOutput()
	if err != nil {
		t.Fatalf("%s failed: %v\n%s", process.Path, err, output)
	}
	return strings.TrimSpace(string(output))
}

type databaseFixture struct {
	host      string
	container string
	url       string
	stopped   bool
}

func startDatabase(t *testing.T) *databaseFixture {
	t.Helper()
	var secret [16]byte
	if _, err := rand.Read(secret[:]); err != nil {
		t.Fatal(err)
	}
	password := hex.EncodeToString(secret[:])
	host := mustSucceed(t, exec.CommandContext(t.Context(), "docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"))
	if !strings.HasPrefix(host, "unix://") {
		t.Fatalf("integration requires a local Docker Unix socket, got %q", host)
	}
	fixture := &databaseFixture{host: host}
	process := fixture.docker(t.Context(), "run", "--detach", "--rm", "--publish", "127.0.0.1::5432",
		"--env", "POSTGRES_USER=ocf", "--env", "POSTGRES_DB=ocf", "--env", "POSTGRES_PASSWORD", postgresImage)
	process.Env = append(process.Env, "POSTGRES_PASSWORD="+password)
	fixture.container = mustSucceed(t, process)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		fixture.stop(ctx, t)
	})
	eventually(t, "PostgreSQL readiness", func(ctx context.Context) error {
		return fixture.docker(ctx, "exec", fixture.container, "pg_isready", "-h", "127.0.0.1",
			"-U", "ocf", "-d", "ocf").Run()
	})
	address := mustSucceed(t, fixture.docker(t.Context(), "port", fixture.container, "5432/tcp"))
	fixture.url = (&url.URL{
		Scheme: "postgres", User: url.UserPassword("ocf", password), Host: address,
		Path: "/ocf", RawQuery: "sslmode=disable",
	}).String()
	return fixture
}

func (fixture *databaseFixture) docker(ctx context.Context, args ...string) *exec.Cmd {
	process := exec.CommandContext(ctx, "docker", append([]string{"--host", fixture.host}, args...)...)
	process.Env = append(os.Environ(), "DOCKER_CONTEXT=")
	return process
}

func (fixture *databaseFixture) stop(ctx context.Context, t *testing.T) {
	t.Helper()
	if fixture.stopped {
		return
	}
	mustSucceed(t, fixture.docker(ctx, "stop", "--time", "2", fixture.container))
	fixture.stopped = true
}

func availableAddress(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return address
}

func startServer(t *testing.T, binary string, env []string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	process := exec.CommandContext(ctx, binary)
	process.Env = env
	output := &bytes.Buffer{}
	process.Stdout = output
	process.Stderr = output
	if err := process.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() { finished <- process.Wait() }()
	t.Cleanup(func() {
		defer cancel()
		select {
		case err := <-finished:
			t.Errorf("starter exited before shutdown: %v\n%s", err, output)
			return
		default:
		}
		if err := process.Process.Signal(os.Interrupt); err != nil {
			t.Error(err)
		}
		select {
		case err := <-finished:
			if err != nil {
				t.Errorf("starter shutdown failed: %v\n%s", err, output)
			}
		case <-time.After(8 * time.Second):
			cancel()
			<-finished
			t.Errorf("starter shutdown timed out\n%s", output)
		}
	})
}

func eventually(t *testing.T, description string, check func(context.Context) error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		attempt, cancel := context.WithTimeout(ctx, time.Second)
		err := check(attempt)
		cancel()
		if err == nil {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s unavailable: %v", description, err)
		case <-ticker.C:
		}
	}
}

func request(ctx context.Context, client *http.Client, endpoint string) (*http.Response, error) {
	query, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	return client.Do(query)
}

func assertArticles(t *testing.T, client *http.Client, endpoint string, expected article) {
	t.Helper()
	response, err := request(t.Context(), client, endpoint)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("unexpected article response: %d, %q", response.StatusCode, response.Header.Get("Content-Type"))
	}
	payload := struct {
		Items []article `json:"items"`
	}{}
	decoder := json.NewDecoder(response.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(payload.Items, []article{expected}) {
		t.Fatalf("expected a single article %+v, got %+v", expected, payload.Items)
	}
}
