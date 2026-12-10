package orangeserve

import (
	"encoding/json/v2"
	"errors"
	"mime"
	"net/http"
)

// JSONBody binds one non-null JSON value and rejects unknown struct fields.
// Use it as Operation.Bind. The operation applies the request size limit.
func JSONBody[I any](r *http.Request) (I, error) {
	var zero I
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return zero, ErrUnsupportedMediaType
	}
	var input *I
	if err := json.UnmarshalRead(r.Body, &input, json.RejectUnknownMembers(true)); err != nil {
		return zero, bodyError(err)
	}
	if input == nil {
		return zero, ErrInvalidRequest
	}
	return *input, nil
}

func bodyError(err error) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return ErrPayloadTooLarge
	}
	return ErrInvalidRequest
}
