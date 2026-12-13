package analyzer

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func moduleFixture(t *testing.T, source map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, code := range source {
		target := filepath.Join(root, "backend", name)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte(code), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func appFixture(t *testing.T) string {
	t.Helper()
	return moduleFixture(t, map[string]string{
		"go.mod":       "module example.com/app\n\ngo 1.27.4\n",
		"repo/repo.go": "package repo\nfunc Find() {}\n",
		"main.go": `package app
import (
  "example.com/app/repo"
  "reflect"
)
type finder interface { Find() }
func Start(other finder, callback func()) {
  repo.Find()
  other.Find()
  callback()
  reflect.ValueOf(other)
}
func Generic[T any](t T) {}
func Apply() { Generic[int](1) }
`,
		"main_test.go": `package app_test
import (
  "example.com/app"
  "testing"
)
func TestApply(t *testing.T) { app.Apply() }
`,
		"extra.go": "//go:build ocextra\n\npackage app\nfunc Extra() {}\n",
	})
}

func assertEdge(t *testing.T, result Result, from, to, kind, certainty string) {
	t.Helper()
	for _, edge := range result.Edges {
		if edge.From == from && edge.To == to && edge.Kind == kind && edge.Certainty == certainty {
			if len(edge.Evidence) == 0 || edge.Evidence[0].Source.Line == 0 {
				t.Fatalf("missing source evidence for %+v", edge)
			}
			return
		}
	}
	t.Errorf("missing %s %s edge from %s to %s", certainty, kind, from, to)
}

func TestAnalyzeGoWorkspace(t *testing.T) {
	result, err := Analyze(context.Background(), Request{Root: appFixture(t), Backend: "backend"})
	if err != nil {
		t.Fatal(err)
	}
	assertEdge(t, result, "file:backend/main.go", "package:serve:example.com/app/repo", "imports", "resolved")
	assertEdge(t, result, "symbol:backend/main.go#Start", "symbol:backend/repo/repo.go#Find", "calls", "resolved")
	assertEdge(t, result, "symbol:backend/main.go#Start", "external:serve:interface-dispatch", "calls", "unknown")
	assertEdge(t, result, "symbol:backend/main.go#Start", "external:serve:function-value", "calls", "unknown")
	assertEdge(t, result, "symbol:backend/main.go#Start", "external:serve:reflection", "calls", "unknown")
	assertEdge(t, result, "symbol:backend/main.go#Apply", "symbol:backend/main.go#Generic", "calls", "resolved")
	assertEdge(t, result, "symbol:backend/main_test.go#TestApply", "symbol:backend/main.go#Apply", "calls", "resolved")
	assertEdge(t, result, "file:backend/extra.go", "external:serve:build-excluded", "owns", "unknown")
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics %+v", result.Diagnostics)
	}
}

func TestTagAndStableOutput(t *testing.T) {
	var outputs [][]byte
	for range 2 {
		result, err := Analyze(context.Background(), Request{
			Root: appFixture(t), Backend: "backend", BuildTags: []string{"ocextra"},
		})
		if err != nil {
			t.Fatal(err)
		}
		assertEdge(t, result, "file:backend/extra.go", "symbol:backend/extra.go#Extra", "owns", "resolved")
		encoded, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		outputs = append(outputs, encoded)
	}
	if !bytes.Equal(outputs[0], outputs[1]) {
		t.Fatal("output differs across workspaces")
	}
}

func TestRejectUnsafeRequestAndReportSourceIssues(t *testing.T) {
	root := moduleFixture(t, map[string]string{
		"go.mod": "module example.com/app\n\ngo 1.27.4\n",
		"bad.go": "package app\nfunc Bad() { unknown() }\n",
	})
	for _, request := range []Request{
		{Root: root, Backend: "../backend"},
		{Root: root, Backend: "backend", BuildTags: []string{"-bad"}},
	} {
		if _, err := Analyze(context.Background(), request); err == nil {
			t.Errorf("accepted invalid request %+v", request)
		}
	}
	result, err := Analyze(context.Background(), Request{Root: root, Backend: "backend"})
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range result.Diagnostics {
		if issue.Location != nil && issue.Location.Path == "backend/bad.go" {
			return
		}
	}
	t.Fatalf("wanted workspace-relative Go type diagnostic: %+v", result.Diagnostics)
}

func TestGoSyntaxVariants(t *testing.T) {
	root := moduleFixture(t, map[string]string{
		"go.mod": "module example.com/app\n\ngo 1.27.4\n",
		"values/values.go": `package values
type Counter struct{}
const Limit = 1
func (c *Counter) Count() int { return Limit }
`,
		"app.go": `package app
import (
  "errors"
  . "example.com/app/values"
)
var First = Limit
func init() {}
func init() {}
func Tuple[T, U any](a T, b U) {}
func Observe(c *Counter, callbacks []func()) {
  errors.New("x")
  c.Count()
  callback := c.Count
  _ = callback
  callbacks[0]()
  Tuple[int, string](1, "sample")
  (func(){})()
  _ = make([]int, 1)
  _ = int(1)
}
`,
		"testdata/ignored.go": "invalid source tree",
	})
	result, err := Analyze(context.Background(), Request{Root: root, Backend: "backend"})
	if err != nil || len(result.Diagnostics) > 0 {
		t.Fatalf("analyze: %v; diagnostics: %+v", err, result.Diagnostics)
	}
	assertEdge(t, result, "file:backend/app.go", "symbol:backend/values/values.go#Limit", "imports", "resolved")
	assertEdge(t, result, "file:backend/app.go", "symbol:backend/values/values.go#Counter", "imports", "resolved")
	assertEdge(t, result, "file:backend/app.go", "symbol:backend/values/values.go#Counter.Count", "imports", "resolved")
	assertEdge(t, result, "symbol:backend/app.go#Observe", "symbol:backend/values/values.go#Counter.Count", "calls", "resolved")
	assertEdge(t, result, "symbol:backend/app.go#Observe", "symbol:backend/app.go#Tuple", "calls", "resolved")
	assertEdge(t, result, "symbol:backend/app.go#Observe", "external:serve:function-value", "calls", "unknown")
	for _, path := range []string{"testdata/ignored.go", "init"} {
		for _, node := range result.Nodes {
			if node.ID == "file:backend/"+path || node.ID == "symbol:backend/app.go#"+path {
				t.Errorf("unexpected node %s", node.ID)
			}
		}
	}
}

func TestBoundaryAndMissingModules(t *testing.T) {
	valid := map[string]string{"go.mod": "module example.com/app\n\ngo 1.27.4\n", "main.go": "package app\n"}
	root := moduleFixture(t, valid)
	missingDependency := moduleFixture(t, map[string]string{
		"go.mod": valid["go.mod"], "main.go": "package app\nimport _ \"example.com/missing\"\n",
	})
	result, err := Analyze(context.Background(), Request{Root: missingDependency, Backend: "backend"})
	if err != nil || len(result.Diagnostics) == 0 {
		t.Fatalf("missing dependency was not diagnosed: %+v / %v", result, err)
	}
	assertEdge(t, result, "file:backend/main.go", "external:serve:unresolved-import:example.com/missing", "imports", "unknown")

	if err := os.Symlink(filepath.Join(root, "backend"), filepath.Join(root, "linked")); err != nil {
		t.Fatal(err)
	}
	localReplacement := moduleFixture(t, map[string]string{
		"go.mod":  valid["go.mod"] + "replace example.com/dependency => ./local\n",
		"main.go": "package app\n", "local/go.mod": "module example.com/dependency\n",
	})
	if _, err := Analyze(context.Background(), Request{Root: localReplacement, Backend: "backend"}); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name, root, backend string
	}{
		{"absolute backend", root, filepath.Join(root, "backend")},
		{"missing backend", root, "missing"},
		{"symlink backend", root, "linked"},
		{"missing root", filepath.Join(root, "missing"), "backend"},
		{"missing module", moduleFixture(t, map[string]string{"main.go": valid["main.go"]}), "backend"},
		{"invalid module", moduleFixture(t, map[string]string{"go.mod": "not a go.mod"}), "backend"},
		{"replacement escapes", moduleFixture(t, map[string]string{"go.mod": valid["go.mod"] + "replace example.com/other => ..\n"}), "backend"},
		{"replacement missing", moduleFixture(t, map[string]string{"go.mod": valid["go.mod"] + "replace example.com/other => ./missing\n"}), "backend"},
	}
	if err := os.Symlink(filepath.Join(root, "backend", "main.go"), filepath.Join(root, "backend", "linked.go")); err != nil {
		t.Fatal(err)
	}
	cases = append(cases, struct{ name, root, backend string }{"symlink source", root, "backend"})
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Analyze(context.Background(), Request{Root: tc.root, Backend: tc.backend}); err == nil {
				t.Error("accepted unsafe or missing input")
			}
		})
	}
}

func TestLocalReplacementBoundary(t *testing.T) {
	fixture := moduleFixture(t, map[string]string{
		"app/backend/main.go": "package app\nimport _ \"example.com/dependency\"\n",
		"shared/go.mod":       "module example.com/dependency\n",
		"shared/lib.go":       "package dependency\n",
		"invalid/go.mod":      "go 1.27.5\n",
	})
	repo := filepath.Join(fixture, "backend")
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	outside := moduleFixture(t, map[string]string{"go.mod": "module example.com/dependency\n"})
	if err := os.Symlink(filepath.Join(outside, "backend"), filepath.Join(repo, "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(repo, "linked-module"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "backend", "go.mod"), filepath.Join(repo, "linked-module", "go.mod")); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name, target string
		valid        bool
	}{
		{"shared module", "../../shared", true},
		{"outside repository", filepath.Join(outside, "backend"), false},
		{"non-module directory", "../..", false},
		{"non-module file", "../../shared/lib.go", false},
		{"missing module directive", "../../invalid", false},
		{"target symlink", "../../linked", false},
		{"go.mod symlink", "../../linked-module", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := filepath.Join(repo, "app")
			input := "module example.com/app\n\ngo 1.27.5\n\nrequire example.com/dependency v0.0.0\n" +
				"replace example.com/dependency => " + tc.target + "\n"
			if err := os.WriteFile(filepath.Join(root, "backend", "go.mod"), []byte(input), 0o644); err != nil {
				t.Fatal(err)
			}
			result, err := Analyze(context.Background(), Request{Root: root, Backend: "backend"})
			if tc.valid {
				if err != nil || len(result.Diagnostics) != 0 {
					t.Fatalf("analyze: %v; diagnostics: %+v", err, result.Diagnostics)
				}
			} else if err == nil {
				t.Fatal("accepted invalid local replacement")
			}
		})
	}
}

func TestCanceledWorkspaceLoad(t *testing.T) {
	root := appFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Analyze(ctx, Request{Root: root, Backend: "backend"}); err == nil {
		t.Fatal("analyzed with a canceled context")
	}
}

func FuzzRelativeBackend(f *testing.F) {
	for _, path := range []string{"backend", "apps/backend", "../backend", "/backend", "x/./backend", "C:\\backend"} {
		f.Add(path)
	}
	f.Fuzz(func(t *testing.T, path string) {
		if !safeRelative(path) {
			return
		}
		base := filepath.Join(t.TempDir(), "workspace")
		joined := filepath.Join(base, filepath.FromSlash(path))
		if relative, inside := relativePath(base, joined); !inside || relative != path {
			t.Fatalf("accepted path %q did not remain a canonical child of the workspace", path)
		}
	})
}
