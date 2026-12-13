package platform

import (
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var (
	tagPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
	slugPattern  = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	emailPattern = regexp.MustCompile(`^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$`)
	digitPattern = regexp.MustCompile(`^[0-9]+$`)
)

// Roles from the frozen permission matrix.
const (
	RoleAdmin  = "admin"
	RoleEditor = "editor"
	RoleAuthor = "author"
)

// ValidRole reports whether the value is one of the three CMS roles.
func ValidRole(role string) bool {
	return role == RoleAdmin || role == RoleEditor || role == RoleAuthor
}

// ValidTag reports whether one tag matches ^[a-z0-9][a-z0-9-]{0,39}$.
func ValidTag(tag string) bool { return tagPattern.MatchString(tag) }

// ValidateTags rejects missing, over-long, duplicate and non-lowercase tags.
// The server never normalizes a tag; an invalid tag is a validation failure.
func ValidateTags(tags []string) error {
	if tags == nil {
		return errors.New("tags is required")
	}
	if len(tags) > 10 {
		return errors.New("tags must contain at most 10 items")
	}
	seen := make(map[string]struct{}, len(tags))
	for _, tag := range tags {
		if !ValidTag(tag) {
			return errors.New("each tag must match ^[a-z0-9][a-z0-9-]{0,39}$")
		}
		if _, duplicate := seen[tag]; duplicate {
			return errors.New("tags must be unique")
		}
		seen[tag] = struct{}{}
	}
	return nil
}

// ValidSlug reports whether a slug is 1..120 characters of lowercase words.
func ValidSlug(slug string) bool {
	size := utf8.RuneCountInString(slug)
	return size >= 1 && size <= 120 && slugPattern.MatchString(slug)
}

// ValidText reports whether a value holds between min and max runes.
func ValidText(value string, min, max int) bool {
	size := utf8.RuneCountInString(value)
	return size >= min && size <= max
}

// NormalizeEmail lowercases and trims an address for storage and lookup.
func NormalizeEmail(address string) string {
	return strings.ToLower(strings.TrimSpace(address))
}

// ValidEmail enforces the 254 character limit and a single address shape.
func ValidEmail(address string) bool {
	return len(address) <= 254 && emailPattern.MatchString(address)
}

// ParseIfMatch reads the quoted numeric version of an If-Match header.
// An empty header reports present=false so the caller can answer 428.
func ParseIfMatch(value string) (version int, present bool, err error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return 0, false, nil
	}
	if len(trimmed) < 3 || trimmed[0] != '"' || trimmed[len(trimmed)-1] != '"' {
		return 0, true, errors.New("If-Match must be a quoted version")
	}
	digits := trimmed[1 : len(trimmed)-1]
	if !digitPattern.MatchString(digits) || len(digits) > 9 {
		return 0, true, errors.New("If-Match must be a quoted positive integer")
	}
	parsed, convErr := strconv.Atoi(digits)
	if convErr != nil || parsed < 1 {
		return 0, true, errors.New("If-Match must be a quoted positive integer")
	}
	return parsed, true, nil
}

// Pagination reads page and pageSize with the documented defaults and bounds.
func Pagination(values url.Values) (page, pageSize int, err error) {
	page, err = integerParameter(values, "page", 1)
	if err != nil {
		return 0, 0, err
	}
	if page < 1 {
		return 0, 0, errors.New("page must be at least 1")
	}
	pageSize, err = integerParameter(values, "pageSize", 20)
	if err != nil {
		return 0, 0, err
	}
	if pageSize < 1 || pageSize > 100 {
		return 0, 0, errors.New("pageSize must be between 1 and 100")
	}
	return page, pageSize, nil
}

func integerParameter(values url.Values, name string, fallback int) (int, error) {
	raw := values.Get(name)
	if raw == "" {
		return fallback, nil
	}
	if !digitPattern.MatchString(raw) || len(raw) > 6 {
		return 0, errors.New(name + " must be a positive integer")
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil {
		return 0, errors.New(name + " must be a positive integer")
	}
	return parsed, nil
}

// EscapeHTML escapes raw HTML so public article content can never become markup.
func EscapeHTML(value string) string {
	return htmlEscape.Replace(value)
}

var htmlEscape = strings.NewReplacer(
	"&", "&amp;",
	"<", "&lt;",
	">", "&gt;",
	"\"", "&#34;",
	"'", "&#39;",
)

// ValidUUID reports whether the value looks like a canonical UUID.
func ValidUUID(value string) bool {
	if len(value) != 36 {
		return false
	}
	for index, char := range value {
		switch index {
		case 8, 13, 18, 23:
			if char != '-' {
				return false
			}
		default:
			if !(char >= '0' && char <= '9') && !(char >= 'a' && char <= 'f') && !(char >= 'A' && char <= 'F') {
				return false
			}
		}
	}
	return true
}
