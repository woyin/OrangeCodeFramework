package orangeserve

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"testing"
	"time"
)

func TestServeDrainsActiveRequests(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	server := NewHTTPServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(entered)
		<-release
		_, _ = io.WriteString(w, "finished")
	}))
	if server.ReadHeaderTimeout <= 0 || server.ReadTimeout <= 0 || server.WriteTimeout <= 0 || server.IdleTimeout <= 0 {
		t.Fatal("server timeouts must be bounded")
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	exited := make(chan error, 1)
	go func() { exited <- Serve(ctx, server, listener, time.Second) }()
	result := make(chan error, 1)
	go func() {
		client := http.Client{Timeout: time.Second}
		response, err := client.Get("http://" + listener.Addr().String())
		if err == nil {
			defer response.Body.Close()
			var body []byte
			body, err = io.ReadAll(response.Body)
			if err == nil && string(body) != "finished" {
				err = fmt.Errorf("unexpected body %q", body)
			}
		}
		result <- err
	}()
	select {
	case <-entered:
	case err := <-result:
		t.Fatalf("request ended before reaching handler: %v", err)
	}
	cancel()
	select {
	case err := <-exited:
		t.Fatalf("server exited before request was released: %v", err)
	default:
	}
	close(release)
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if err := <-exited; err != nil {
		t.Fatal(err)
	}
}

type transactionDriver struct {
	trace      []string
	rolledBack chan struct{}
}

func (d *transactionDriver) Connect(context.Context) (driver.Conn, error) { return d, nil }
func (d *transactionDriver) Driver() driver.Driver                        { return d }
func (d *transactionDriver) Open(string) (driver.Conn, error)             { return d, nil }
func (*transactionDriver) Close() error                                   { return nil }
func (*transactionDriver) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("not used by test")
}
func (d *transactionDriver) Begin() (driver.Tx, error) {
	d.trace = append(d.trace, "begin")
	return d, nil
}
func (d *transactionDriver) Commit() error { d.trace = append(d.trace, "commit"); return nil }
func (d *transactionDriver) Rollback() error {
	d.trace = append(d.trace, "rollback")
	if d.rolledBack != nil {
		close(d.rolledBack)
	}
	return nil
}

func TestTransactionCommitRollbackAndPanic(t *testing.T) {
	failure := errors.New("service failed")
	for _, tc := range []struct {
		name, finish string
		err          error
		panics       bool
	}{
		{"success", "commit", nil, false},
		{"failure", "rollback", failure, false},
		{"panic", "rollback", nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &transactionDriver{}
			db := sql.OpenDB(d)
			t.Cleanup(func() { _ = db.Close() })
			func() {
				defer func() {
					if recovered := recover(); (recovered != nil) != tc.panics {
						t.Errorf("unexpected panic %v", recovered)
					}
				}()
				err := InTransaction(t.Context(), db, nil, func(*sql.Tx) error {
					if tc.panics {
						panic("test callback panic")
					}
					return tc.err
				})
				if !errors.Is(err, tc.err) {
					t.Errorf("unexpected error %v", err)
				}
			}()
			if !reflect.DeepEqual(d.trace, []string{"begin", tc.finish}) {
				t.Fatalf("unexpected transaction trace %v", d.trace)
			}
		})
	}
}

func TestServeClosesActiveConnectionsAtDeadline(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	entered, finished := make(chan struct{}), make(chan struct{})
	server := NewHTTPServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(entered)
		<-r.Context().Done()
		close(finished)
	}))

	if err := Serve(t.Context(), server, listener, 0); err == nil {
		t.Fatal("accepted unbounded shutdown")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	exited := make(chan error, 1)
	go func() { exited <- Serve(ctx, server, listener, 10*time.Millisecond) }()
	client := http.Client{Timeout: time.Second}
	requestDone := make(chan error, 1)
	go func() {
		response, err := client.Get("http://" + listener.Addr().String())
		if response != nil {
			_ = response.Body.Close()
		}
		requestDone <- err
	}()
	select {
	case <-entered:
	case err := <-requestDone:
		t.Fatalf("request ended before reaching handler: %v", err)
	}
	cancel()
	if err := <-exited; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unexpected shutdown result %v", err)
	}
	if err := <-requestDone; err == nil {
		t.Fatal("active connection was not closed")
	}
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("handler context was not cancelled by forced shutdown")
	}
}

func TestTransactionCancelledBeforeBegin(t *testing.T) {
	driver := &transactionDriver{}
	db := sql.OpenDB(driver)
	t.Cleanup(func() { _ = db.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	err := InTransaction(ctx, db, nil, func(*sql.Tx) error { t.Fatal("cancelled transaction reached callback"); return nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected begin error %v", err)
	}
	if len(driver.trace) != 0 {
		t.Fatalf("unexpected database calls %v", driver.trace)
	}
}

func TestTransactionCancelsBeforeCommit(t *testing.T) {
	d := &transactionDriver{rolledBack: make(chan struct{})}
	db := sql.OpenDB(d)
	t.Cleanup(func() { _ = db.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	err := InTransaction(ctx, db, nil, func(*sql.Tx) error {
		cancel()
		select {
		case <-d.rolledBack:
			return nil
		case <-time.After(time.Second):
			return errors.New("database/sql did not roll back the cancelled transaction")
		}
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected transaction error %v", err)
	}
	if !reflect.DeepEqual(d.trace, []string{"begin", "rollback"}) {
		t.Fatalf("unexpected transaction trace %v", d.trace)
	}
}
