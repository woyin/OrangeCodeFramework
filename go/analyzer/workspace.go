package analyzer

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/mod/modfile"
)

func analyzerEnv() []string {
	// The analysis chooses the installed Go toolchain and local cache. Ignore a
	// project's workspace, injected Go flags and external packages drivers.
	return append(os.Environ(), "GOWORK=off", "GOENV=off", "GOTOOLCHAIN=local", "GOFLAGS=-mod=readonly",
		"GOPACKAGESDRIVER=off", "GOPROXY=off", "GOSUMDB=off", "CGO_ENABLED=0")
}

func relativePath(parent, name string) (string, bool) {
	if name == "" {
		return "", false
	}
	relative, err := filepath.Rel(parent, name)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || filepath.IsAbs(relative) {
		return "", false
	}
	return filepath.ToSlash(relative), true
}

func workspace(request Request) (string, string, []string, error) {
	if !filepath.IsAbs(request.Root) || !safeRelative(request.Backend) {
		return "", "", nil, errors.New("expected an absolute workspace root and a relative backend directory")
	}
	for _, tag := range request.BuildTags {
		if !buildTag.MatchString(tag) {
			return "", "", nil, fmt.Errorf("invalid Go build tag %q", tag)
		}
	}
	root, err := filepath.EvalSymlinks(request.Root)
	if err != nil {
		return "", "", nil, fmt.Errorf("resolve workspace root: %w", err)
	}
	dir := filepath.Join(root, filepath.FromSlash(request.Backend))
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", "", nil, fmt.Errorf("resolve backend directory: %w", err)
	}
	if resolved != dir {
		return "", "", nil, errors.New("backend directory must not use symlinks")
	}
	files, err := collectSources(root, dir)
	if err != nil {
		return "", "", nil, err
	}
	if err := checkModule(dir); err != nil {
		return "", "", nil, err
	}
	return root, dir, files, nil
}

func safeRelative(path string) bool {
	if strings.ContainsAny(path, "\\:") {
		return false
	}
	for _, part := range strings.Split(path, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func collectSources(root, dir string) ([]string, error) {
	var paths []string
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return fmt.Errorf("backend must not contain symlinks: %s", entry.Name())
		}
		if path != dir && entry.IsDir() {
			name := entry.Name()
			if strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") || name == "vendor" || name == "testdata" || name == "node_modules" {
				return filepath.SkipDir
			}
		}
		if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".go") {
			relative, _ := relativePath(root, path)
			paths = append(paths, relative)
		}
		return nil
	})
	return paths, err
}

func checkModule(dir string) error {
	input, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	if err != nil {
		return fmt.Errorf("read backend go.mod: %w", err)
	}
	module, err := modfile.Parse("go.mod", input, nil)
	if err != nil {
		return fmt.Errorf("parse backend go.mod: %w", err)
	}
	for _, replacement := range module.Replace {
		if replacement.New.Version != "" {
			continue
		}
		path := replacement.New.Path
		if !filepath.IsAbs(path) {
			path = filepath.Join(dir, path)
		}
		resolved, err := filepath.EvalSymlinks(path)
		if err != nil || resolved != path {
			return fmt.Errorf("local Go module replacement does not resolve to a regular path: %s", replacement.Old.Path)
		}
		if _, inside := relativePath(dir, resolved); !inside {
			return fmt.Errorf("local Go module replacement must remain inside backend: %s", replacement.Old.Path)
		}
	}
	return nil
}
