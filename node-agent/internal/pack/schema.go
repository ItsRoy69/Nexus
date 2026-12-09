package pack

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// Schema is a JSON Schema document; Validate supports the keywords the contracts' generated
// schemas use (type, required, properties, additionalProperties, patternProperties, pattern,
// const, enum, anyOf, minimum, maximum, minLength, maxLength, items, minItems, maxItems).
type Schema map[string]any

// LoadSchema reads a schema file.
func LoadSchema(file string) (Schema, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var s Schema
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	if err := dec.Decode(&s); err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
	}
	return s, nil
}

// ValidateJSON checks a JSON document against the schema and lists every problem.
func (s Schema) ValidateJSON(doc []byte) []string {
	var v any
	dec := json.NewDecoder(bytes.NewReader(doc))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		return []string{err.Error()}
	}
	return validate(map[string]any(s), v, "$")
}

func validate(s map[string]any, v any, at string) []string {
	var errs []string
	fail := func(format string, args ...any) { errs = append(errs, at+": "+fmt.Sprintf(format, args...)) }

	if alts, ok := s["anyOf"].([]any); ok {
		matched := false
		for _, sub := range alts {
			if m, ok := sub.(map[string]any); ok && len(validate(m, v, at)) == 0 {
				matched = true
				break
			}
		}
		if !matched {
			fail("matches none of the allowed forms")
		}
	}
	if c, ok := s["const"]; ok && !equal(c, v) {
		fail("must be %v", c)
	}
	if enum, ok := s["enum"].([]any); ok {
		found := false
		for _, e := range enum {
			if equal(e, v) {
				found = true
			}
		}
		if !found {
			fail("is not one of the allowed values")
		}
	}
	if t, ok := s["type"].(string); ok && !hasType(v, t) {
		fail("must be a %s", t)
		return errs
	}
	switch val := v.(type) {
	case string:
		n := utf8.RuneCountInString(val)
		if min, ok := num(s["minLength"]); ok && float64(n) < min {
			fail("is shorter than %v", min)
		}
		if max, ok := num(s["maxLength"]); ok && float64(n) > max {
			fail("is longer than %v", max)
		}
		if p, ok := s["pattern"].(string); ok {
			re, err := regexp.Compile(p)
			if err != nil {
				fail("schema pattern %q does not compile", p)
			} else if !re.MatchString(val) {
				fail("does not match %s", p)
			}
		}
	case json.Number:
		f, _ := new(big.Float).SetString(val.String())
		x, _ := f.Float64()
		if min, ok := num(s["minimum"]); ok && x < min {
			fail("is below %v", min)
		}
		if max, ok := num(s["maximum"]); ok && x > max {
			fail("is above %v", max)
		}
	case []any:
		if min, ok := num(s["minItems"]); ok && float64(len(val)) < min {
			fail("has fewer than %v items", min)
		}
		if max, ok := num(s["maxItems"]); ok && float64(len(val)) > max {
			fail("has more than %v items", max)
		}
		if items, ok := s["items"].(map[string]any); ok {
			for i, item := range val {
				errs = append(errs, validate(items, item, fmt.Sprintf("%s[%d]", at, i))...)
			}
		}
	case map[string]any:
		if req, ok := s["required"].([]any); ok {
			for _, r := range req {
				if k, _ := r.(string); k != "" {
					if _, ok := val[k]; !ok {
						fail("is missing %q", k)
					}
				}
			}
		}
		props, _ := s["properties"].(map[string]any)
		pprops, _ := s["patternProperties"].(map[string]any)
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			child := at + "." + k
			known := false
			if ps, ok := props[k].(map[string]any); ok {
				known = true
				errs = append(errs, validate(ps, val[k], child)...)
			}
			for p, ps := range pprops {
				if re, err := regexp.Compile(p); err == nil && re.MatchString(k) {
					known = true
					if m, ok := ps.(map[string]any); ok {
						errs = append(errs, validate(m, val[k], child)...)
					}
				}
			}
			if !known {
				switch ap := s["additionalProperties"].(type) {
				case bool:
					if !ap {
						errs = append(errs, child+": is not allowed")
					}
				case map[string]any:
					errs = append(errs, validate(ap, val[k], child)...)
				}
			}
		}
	}
	return errs
}

func num(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := n.Float64()
	return f, err == nil
}

func hasType(v any, t string) bool {
	switch t {
	case "object":
		_, ok := v.(map[string]any)
		return ok
	case "array":
		_, ok := v.([]any)
		return ok
	case "string":
		_, ok := v.(string)
		return ok
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "null":
		return v == nil
	case "number":
		_, ok := v.(json.Number)
		return ok
	case "integer":
		n, ok := v.(json.Number)
		return ok && !strings.ContainsAny(n.String(), ".eE")
	}
	return true
}

func equal(a, b any) bool {
	an, aok := a.(json.Number)
	bn, bok := b.(json.Number)
	if aok && bok {
		return an.String() == bn.String()
	}
	return fmt.Sprint(a) == fmt.Sprint(b) && fmt.Sprintf("%T", a) == fmt.Sprintf("%T", b)
}
