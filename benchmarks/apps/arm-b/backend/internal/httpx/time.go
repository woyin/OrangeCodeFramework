package httpx

import "time"

// TimeLayout renders UTC RFC3339 timestamps at millisecond precision. Storage
// also truncates to the millisecond so serialised order equals stored order.
const TimeLayout = "2006-01-02T15:04:05.000Z"

// FormatTime renders a timestamp for the wire.
func FormatTime(t time.Time) string { return t.UTC().Format(TimeLayout) }

// FormatOptionalTime renders a nullable timestamp for the wire.
func FormatOptionalTime(t *time.Time) *string {
	if t == nil {
		return nil
	}
	formatted := FormatTime(*t)
	return &formatted
}

// TruncateToMillis drops sub-millisecond precision so stored and serialised
// timestamps are identical.
func TruncateToMillis(t time.Time) time.Time { return t.UTC().Truncate(time.Millisecond) }
