// Command orangecode-go-analyzer reads one request and writes one response on stdio.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"

	"example.com/orangecode/analyzer"
)

func main() {
	os.Exit(run(context.Background(), os.Stdin, os.Stdout, os.Stderr))
}

const requestBytes = 64 * 1024

func run(ctx context.Context, input io.Reader, output, problems io.Writer) int {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt)
	defer stop()
	data, err := io.ReadAll(io.LimitReader(input, requestBytes+1))
	if err != nil || len(data) > requestBytes || !json.Valid(data) {
		fmt.Fprintln(problems, "expected a single JSON request of at most 64 KiB")
		return 2
	}
	var request analyzer.Request
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		fmt.Fprintf(problems, "invalid Go analyzer request: %v\n", err)
		return 2
	}
	result, err := analyzer.Analyze(ctx, request)
	if err != nil {
		fmt.Fprintln(problems, err)
		if ctx.Err() != nil {
			return 130
		}
		return 2
	}
	if err := json.NewEncoder(output).Encode(result); err != nil {
		fmt.Fprintln(problems, err)
		return 3
	}
	return 0
}
