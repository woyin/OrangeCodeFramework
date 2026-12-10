package orangeserve

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/http"
	"time"
)

// NewHTTPServer creates a standard server with bounded I/O timeouts. Configure
// TLS and any application middleware before passing it to Serve.
func NewHTTPServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       time.Minute,
	}
}

// Serve uses the provided listener and drains requests on context cancellation.
// If the shutdown deadline expires, Serve closes active connections.
func Serve(ctx context.Context, server *http.Server, listener net.Listener, shutdownTimeout time.Duration) error {
	if shutdownTimeout <= 0 {
		return errors.New("shutdown timeout must be positive")
	}
	exited := make(chan error, 1)
	go func() {
		err := server.Serve(listener)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		exited <- err
	}()
	select {
	case err := <-exited:
		return err
	case <-ctx.Done():
	}
	// The signal cancellation starts shutdown. The drain has its own deadline.
	shutdown, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownTimeout)
	defer cancel()
	err := server.Shutdown(shutdown)
	if err != nil {
		err = errors.Join(err, server.Close())
	}
	return errors.Join(err, <-exited)
}

// InTransaction starts a transaction at the service boundary. It commits only
// when the callback succeeds and rolls back on callback failure or panic.
func InTransaction(ctx context.Context, db *sql.DB, options *sql.TxOptions, execute func(*sql.Tx) error) (err error) {
	tx, err := db.BeginTx(ctx, options)
	if err != nil {
		return err
	}
	defer func() {
		if rollback := tx.Rollback(); rollback != nil && !errors.Is(rollback, sql.ErrTxDone) {
			err = errors.Join(err, rollback)
		}
	}()
	if err := execute(tx); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	err = tx.Commit()
	if errors.Is(err, sql.ErrTxDone) {
		// database/sql may finish automatic rollback between the check and Commit.
		return errors.Join(err, ctx.Err())
	}
	return err
}
