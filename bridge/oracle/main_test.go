package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/sijms/go-ora/v2/network"
)

func TestHandshakeAndErrorFrames(t *testing.T) {
	b := bridge{connections: make(map[uint64]*connection)}
	reply := b.handle(request{ID: 42, Method: "hello", Params: json.RawMessage(`{}`)})
	if reply.ID != 42 || reply.Error != nil || reply.Result.(map[string]int)["version"] != version {
		t.Fatalf("invalid handshake: %+v", reply)
	}
	reply = b.handle(request{ID: 43, Method: "fetch", Params: json.RawMessage(`{"conn_id":1}`)})
	if reply.ID != 43 || reply.Error == nil || reply.Error.Code != "connect" {
		t.Fatalf("invalid missing-session error: %+v", reply)
	}
	b.connections[7] = &connection{}
	for _, bad := range []string{"", "   ", `bad"name`, "bad\x00name"} {
		payload, _ := json.Marshal(map[string]any{"conn_id": 7, "schema": bad})
		reply = b.handle(request{ID: 44, Method: "set_schema", Params: payload})
		if reply.Error == nil || reply.Error.Code != "config" {
			t.Fatalf("expected config error for schema %q: %+v", bad, reply)
		}
	}
}

func TestWireValuesPreservePrecisionAndOffset(t *testing.T) {
	const number = "1234567890123456789012345678.1234567890"
	if value := wireValue(number, "NUMBER"); value != number {
		t.Fatalf("changed decimal: %v", value)
	}
	date := time.Date(2026, 1, 20, 10, 30, 0, 0, time.FixedZone("fixture", -18000))
	if value := wireValue(date, "TIMESTAMP WITH TIME ZONE"); value != "2026-01-20 10:30:00-05:00" {
		t.Fatalf("changed timestamp: %v", value)
	}
	if value := wireValue([]byte{0, 255}, "RAW"); value != "0x00ff" {
		t.Fatalf("changed binary: %v", value)
	}
}

func TestNormalizeBindsConvertsWholeNumbersToInt64(t *testing.T) {
	normalized := normalizeBinds([]any{"SFBZ0800", float64(101), float64(0), float64(3.5), nil})
	if normalized[0] != "SFBZ0800" {
		t.Fatalf("unexpected string bind: %#v", normalized[0])
	}
	if value, ok := normalized[1].(int64); !ok || value != 101 {
		t.Fatalf("expected int64(101), got %#v (%T)", normalized[1], normalized[1])
	}
	if value, ok := normalized[2].(int64); !ok || value != 0 {
		t.Fatalf("expected int64(0), got %#v (%T)", normalized[2], normalized[2])
	}
	if value, ok := normalized[3].(float64); !ok || value != 3.5 {
		t.Fatalf("expected float64(3.5), got %#v (%T)", normalized[3], normalized[3])
	}
	if normalized[4] != nil {
		t.Fatalf("expected nil bind, got %#v", normalized[4])
	}
}

func TestConnectErrorPreservesOracleDiagnostics(t *testing.T) {
	auth := connectError(&network.OracleError{ErrCode: 1017, ErrMsg: "ORA-01017: invalid username/password; logon denied\n"})
	if auth.Code != "auth" || auth.Message != "Authentication failed" {
		t.Fatalf("unexpected auth error: %+v", auth)
	}

	limit := connectError(&network.OracleError{ErrCode: 2391, ErrMsg: "ORA-02391: exceeded simultaneous SESSIONS_PER_USER limit\n"})
	if limit.Code != "connect" || !strings.Contains(limit.Message, "ORA-02391") || !strings.Contains(limit.Message, "Shared session") {
		t.Fatalf("unexpected session limit error: %+v", limit)
	}

	service := connectError(network.NewOracleError(12514))
	if service.Code != "connect" || !strings.Contains(service.Message, "ORA-12514") {
		t.Fatalf("unexpected service error: %+v", service)
	}

	shortCode := connectError(network.NewOracleError(28))
	if shortCode.Code != "connect" || shortCode.Message != "ORA-00028" {
		t.Fatalf("unexpected short ORA error: %+v", shortCode)
	}

	deadline := connectError(context.DeadlineExceeded)
	if deadline.Code != "timeout" {
		t.Fatalf("expected timeout code for deadline exceeded, got %+v", deadline)
	}

	reset := connectError(network.ErrConnReset)
	if reset.Code != "timeout" {
		t.Fatalf("expected timeout code for connection reset, got %+v", reset)
	}

	transport := connectError(errors.New("dial tcp 10.0.0.1:1521: i/o timeout"))
	if transport.Code != "connect" || transport.Message != "Could not connect to Oracle" {
		t.Fatalf("unexpected generic transport error: %+v", transport)
	}
}

func TestRollbackAfterResetSkipsReconnect(t *testing.T) {
	b := bridge{connections: make(map[uint64]*connection)}
	c := &connection{}
	c.reset.Store(true)
	b.connections[9] = c

	reply := b.handle(request{
		ID:     50,
		Method: "rollback",
		Params: json.RawMessage(`{"conn_id":9}`),
	})
	if reply.Error != nil || reply.Result != true {
		t.Fatalf("expected rollback after reset to succeed immediately: %+v", reply)
	}
	if !c.reset.Load() {
		t.Fatalf("expected reset flag to remain set until next real query or close")
	}
}

func TestCloseInterruptsActiveContextBeforeLocking(t *testing.T) {
	b := bridge{connections: make(map[uint64]*connection)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	c := &connection{cancel: cancel, closed: true}
	c.mu.Lock()
	b.connections[10] = c

	done := make(chan response, 1)
	go func() {
		done <- b.handle(request{
			ID:     51,
			Method: "close",
			Params: json.RawMessage(`{"conn_id":10}`),
		})
	}()

	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		c.mu.Unlock()
		t.Fatalf("expected close to interrupt active context before acquiring connection lock")
	}
	c.mu.Unlock()
	<-done
}

type stubConnector struct{}

func (stubConnector) Connect(context.Context) (driver.Conn, error) { return &stubConn{}, nil }
func (stubConnector) Driver() driver.Driver                        { return nil }

type stubConn struct{}

func (c *stubConn) Prepare(string) (driver.Stmt, error) { return nil, errors.New("unused") }
func (c *stubConn) Close() error                        { return nil }
func (c *stubConn) Begin() (driver.Tx, error)           { return &stubTx{}, nil }
func (c *stubConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	return &stubTx{}, nil
}
func (c *stubConn) ExecContext(context.Context, string, []driver.NamedValue) (driver.Result, error) {
	return driver.RowsAffected(0), nil
}
func (c *stubConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	return &stubRows{}, nil
}

type stubTx struct{}

func (*stubTx) Commit() error   { return nil }
func (*stubTx) Rollback() error { return nil }

type stubRows struct{ yielded bool }

func (*stubRows) Columns() []string { return []string{"ID"} }
func (*stubRows) Close() error      { return nil }
func (r *stubRows) Next(dest []driver.Value) error {
	if r.yielded {
		return io.EOF
	}
	r.yielded = true
	dest[0] = int64(1)
	return nil
}

func TestBeginKeepsTransactionAliveForSubsequentExecute(t *testing.T) {
	db := sql.OpenDB(stubConnector{})
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatalf("open stub conn: %v", err)
	}
	defer conn.Close()

	b := bridge{connections: map[uint64]*connection{
		11: {db: db, conn: conn, readOnly: true},
	}}

	begin := b.handle(request{
		ID:     60,
		Method: "begin",
		Params: json.RawMessage(`{"conn_id":11,"timeout_ms":5000}`),
	})
	if begin.Error != nil || begin.Result != true {
		t.Fatalf("begin failed: %+v", begin)
	}

	exec := b.handle(request{
		ID:     61,
		Method: "execute",
		Params: json.RawMessage(`{"conn_id":11,"sql":"SELECT 1 FROM dual","returns_rows":true,"timeout_ms":5000}`),
	})
	if exec.Error != nil {
		t.Fatalf("execute after begin failed (transaction was prematurely cancelled): %+v", exec.Error)
	}
	result := exec.Result.(executeResult)
	fetch := b.handle(request{
		ID:     62,
		Method: "fetch",
		Params: json.RawMessage(`{"conn_id":11,"query_id":1,"n":10}`),
	})
	if fetch.Error != nil {
		t.Fatalf("fetch failed: %+v", fetch.Error)
	}
	if result.Query != 1 || len(fetch.Result.(page).Rows) != 1 {
		t.Fatalf("unexpected execute/fetch result: exec=%+v fetch=%+v", result, fetch.Result)
	}

	rollback := b.handle(request{
		ID:     63,
		Method: "rollback",
		Params: json.RawMessage(`{"conn_id":11}`),
	})
	if rollback.Error != nil || rollback.Result != true {
		t.Fatalf("rollback failed: %+v", rollback)
	}
}
