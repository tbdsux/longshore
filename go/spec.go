package longshore

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"slices"

	"github.com/tbdsux/longshore/go/internal/spec"
)

type hexBytes []byte

func (b *hexBytes) UnmarshalText(text []byte) (err error) {
	*b, err = hex.DecodeString(string(text))

	return err
}

type signature struct {
	Types []string
	Match []struct {
		Offset int
		Within int
		Hex    hexBytes
	}
	Weak bool
}

var signatures = func() (list []signature) {
	if err := json.Unmarshal(spec.Signatures, &list); err != nil {
		panic(err)
	}

	return list
}()

func (s signature) matches(head []byte) bool {
	for _, m := range s.Match {
		if m.Within > 0 {
			if !bytes.Contains(head[:min(m.Within, len(head))], m.Hex) {
				return false
			}
		} else if !bytes.HasPrefix(head[min(m.Offset, len(head)):], m.Hex) {
			return false
		}
	}

	return true
}

// typeAllowed applies the type rules in spec/protocol.md to the start of a file.
func typeAllowed(head []byte, declared string, allowed []string) bool {
	hasRule := slices.ContainsFunc(signatures, func(s signature) bool { return slices.Contains(s.Types, declared) })
	if i := slices.IndexFunc(signatures, func(s signature) bool { return (hasRule || !s.Weak) && s.matches(head) }); i >= 0 {
		return slices.ContainsFunc(signatures[i].Types, func(t string) bool { return slices.Contains(allowed, t) })
	}

	return !hasRule
}
