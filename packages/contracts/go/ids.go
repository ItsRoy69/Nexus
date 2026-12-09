package contracts

import (
	"crypto/rand"
	"time"
)

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// NewID returns a ULID with a type prefix, such as "job_01JZ...". 48-bit millisecond time,
// 80 random bits; IDs from different milliseconds sort by time.
func NewID(prefix string, now time.Time) string {
	var out [26]byte
	ms := uint64(now.UnixMilli())
	for i := 9; i >= 0; i-- {
		out[i] = crockford[ms%32]
		ms /= 32
	}
	var rnd [16]byte
	_, _ = rand.Read(rnd[:])
	for i := 0; i < 16; i++ {
		out[10+i] = crockford[rnd[i]&31]
	}
	return prefix + "_" + string(out[:])
}
