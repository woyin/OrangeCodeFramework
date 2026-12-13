package platform

import "time"

// FormatTime renders a stored timestamp as an RFC 3339 UTC string.
func FormatTime(value time.Time) string {
	return value.UTC().Format(time.RFC3339Nano)
}

// FormatTimePtr renders a nullable timestamp, keeping JSON null for absent values.
func FormatTimePtr(value *time.Time) *string {
	if value == nil {
		return nil
	}
	formatted := FormatTime(*value)
	return &formatted
}
