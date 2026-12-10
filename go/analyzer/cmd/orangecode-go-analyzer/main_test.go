package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"path/filepath"
	"strings"
	"testing"

	"example.com/orangecode/analyzer"
)

func TestInvalidRequest(t *testing.T) {
	for _, input := range []string{
		"", "{", `{"root":"/","backend":"backend","extra":true}`, `{"root":"/","backend":"backend"} {}`,
		strings.Repeat("a", 65537),
	} {
		output, problems := &bytes.Buffer{}, &bytes.Buffer{}
		status := run(context.Background(), strings.NewReader(input), output, problems)
		if status != 2 || problems.Len() == 0 || output.Len() != 0 {
			t.Errorf("invalid request: code %d, stdout %q, stderr %q", status, output, problems)
		}
	}
}

func TestRun(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name    string
		ctx     context.Context
		request analyzer.Request
		code    int
		output  io.Writer
	}{
		{"success", context.Background(), analyzer.Request{Root: filepath.Dir(root), Backend: "analyzer"}, 0, &bytes.Buffer{}},
		{"invalid backend", context.Background(), analyzer.Request{Root: root, Backend: "none"}, 2, &bytes.Buffer{}},
		{"broken output", context.Background(), analyzer.Request{Root: filepath.Dir(root), Backend: "analyzer"}, 3, brokenOutput{}},
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	cases = append(cases, struct {
		name    string
		ctx     context.Context
		request analyzer.Request
		code    int
		output  io.Writer
	}{"canceled", ctx, cases[0].request, 130, &bytes.Buffer{}})
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			input, err := json.Marshal(tc.request)
			if err != nil {
				t.Fatal(err)
			}
			problems := &bytes.Buffer{}
			status := run(tc.ctx, bytes.NewReader(input), tc.output, problems)
			if status != tc.code {
				t.Errorf("exit %d, want %d: %s", status, tc.code, problems)
			}
			if buffer, ok := tc.output.(*bytes.Buffer); ok && tc.code == 0 && !json.Valid(buffer.Bytes()) {
				t.Errorf("invalid analyzer output: %s", buffer)
			}
		})
	}
}

type brokenOutput struct{}

func (brokenOutput) Write([]byte) (int, error) {
	return 0, io.ErrClosedPipe
}
