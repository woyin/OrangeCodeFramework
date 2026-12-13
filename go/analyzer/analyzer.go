// Package analyzer indexes Go sources using the selected native build configuration.
package analyzer

import (
	"context"
	"fmt"
	"go/token"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/tools/go/packages"
)

// Request selects a Go module inside a workspace and optional build tags.
type Request struct {
	Root      string   `json:"root"`
	Backend   string   `json:"backend"`
	BuildTags []string `json:"buildTags,omitempty"`
}

// Source locates evidence relative to the workspace.
type Source struct {
	Path   string `json:"path"`
	Line   int    `json:"line,omitempty"`
	Column int    `json:"column,omitempty"`
	Symbol string `json:"symbol,omitempty"`
}

type node struct {
	ID       string  `json:"id"`
	Kind     string  `json:"kind"`
	Stack    string  `json:"stack"`
	Label    string  `json:"label"`
	Source   *Source `json:"source,omitempty"`
	Metadata any     `json:"metadata,omitempty"`
}

type evidence struct {
	Source Source `json:"source"`
	Reason string `json:"reason"`
}

type edge struct {
	From      string     `json:"from"`
	To        string     `json:"to"`
	Kind      string     `json:"kind"`
	Certainty string     `json:"certainty"`
	Evidence  []evidence `json:"evidence"`
}

type diagnostic struct {
	SchemaVersion string   `json:"schemaVersion"`
	Code          string   `json:"code"`
	Severity      string   `json:"severity"`
	Message       string   `json:"message"`
	Category      string   `json:"category"`
	Location      *Source  `json:"location,omitempty"`
	Evidence      []string `json:"evidence"`
}

// Result is the Go contribution to the shared graph protocol.
type Result struct {
	Nodes       []node       `json:"nodes"`
	Edges       []edge       `json:"edges"`
	Diagnostics []diagnostic `json:"diagnostics"`
}

type graph struct {
	nodes    map[string]node
	edges    map[[4]string]edge
	issues   map[string]diagnostic
	root     string
	packages map[string]bool
}

var buildTag = regexp.MustCompile(`^[a-zA-Z0-9_.]+$`)

// Analyze indexes declarations, imports and calls without executing project source.
func Analyze(ctx context.Context, request Request) (Result, error) {
	root, dir, files, err := workspace(request)
	if err != nil {
		return Result{}, err
	}
	config := &packages.Config{
		Context: ctx,
		Dir:     dir,
		Env:     analyzerEnv(),
		Mode:    packages.LoadSyntax | packages.NeedModule,
		Tests:   true,
	}
	if len(request.BuildTags) > 0 {
		config.BuildFlags = []string{"-tags=" + strings.Join(request.BuildTags, ",")}
	}
	loaded, err := packages.Load(config, "./...")
	if err != nil {
		return Result{}, fmt.Errorf("load Go workspace packages: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	index := graph{make(map[string]node), make(map[[4]string]edge), make(map[string]diagnostic), root, make(map[string]bool)}
	for _, pkg := range loaded {
		index.packages[pkg.PkgPath] = len(pkg.Syntax) > 0
	}
	for _, pkg := range loaded {
		index.addPackage(pkg)
	}
	index.addExcluded(files)
	return index.result(), nil
}

func (g *graph) location(pos token.Position) (Source, bool) {
	path, ok := relativePath(g.root, pos.Filename)
	if !ok {
		return Source{}, false
	}
	return Source{Path: path, Line: pos.Line, Column: pos.Column}, true
}

func (g *graph) addFile(src Source, kind string) string {
	id := "file:" + src.Path
	if _, exists := g.nodes[id]; !exists {
		g.nodes[id] = node{ID: id, Kind: kind, Stack: "serve", Label: src.Path, Source: &Source{Path: src.Path, Line: 1, Column: 1}}
	}
	return id
}

func (g *graph) external(kind, label string) string {
	id := "external:serve:" + kind
	g.nodes[id] = node{ID: id, Kind: "external", Stack: "serve", Label: label}
	return id
}

func (g *graph) connect(from, to, kind, certainty string, src Source, reason string) {
	key := [4]string{from, to, kind, certainty}
	link, exists := g.edges[key]
	if !exists {
		link = edge{From: from, To: to, Kind: kind, Certainty: certainty}
	}
	item := evidence{Source: src, Reason: reason}
	if !slices.Contains(link.Evidence, item) {
		link.Evidence = append(link.Evidence, item)
	}
	g.edges[key] = link
}

func (g *graph) addExcluded(files []string) {
	for _, path := range files {
		if _, exists := g.nodes["file:"+path]; exists {
			continue
		}
		src := Source{Path: path, Line: 1, Column: 1}
		from := g.addFile(src, "file")
		target := g.external("build-excluded", "Sources omitted from the selected Go build")
		g.connect(from, target, "owns", "unknown", src, "Source outside the selected build configuration")
	}
}

func (g *graph) result() Result {
	result := Result{Nodes: []node{}, Edges: []edge{}, Diagnostics: []diagnostic{}}
	for _, item := range g.nodes {
		result.Nodes = append(result.Nodes, item)
	}
	for _, item := range g.edges {
		slices.SortFunc(item.Evidence, func(a, b evidence) int {
			return strings.Compare(evidenceKey(a), evidenceKey(b))
		})
		result.Edges = append(result.Edges, item)
	}
	for _, item := range g.issues {
		result.Diagnostics = append(result.Diagnostics, item)
	}
	slices.SortFunc(result.Nodes, func(a, b node) int { return strings.Compare(a.ID, b.ID) })
	slices.SortFunc(result.Edges, func(a, b edge) int {
		return strings.Compare(edgeKey(a), edgeKey(b))
	})
	slices.SortFunc(result.Diagnostics, func(a, b diagnostic) int {
		return strings.Compare(diagnosticKey(a), diagnosticKey(b))
	})
	return result
}

func evidenceKey(e evidence) string {
	return fmt.Sprintf("%s:%09d:%09d:%s", e.Source.Path, e.Source.Line, e.Source.Column, e.Reason)
}

func edgeKey(e edge) string {
	return strings.Join([]string{e.From, e.To, e.Kind, e.Certainty}, "\x00")
}

func diagnosticKey(d diagnostic) string {
	if d.Location == nil {
		return d.Message
	}
	return evidenceKey(evidence{Source: *d.Location, Reason: d.Message})
}
