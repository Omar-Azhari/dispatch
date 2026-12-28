// Package imagemeta removes embedded metadata from uploaded proof images. Phone cameras write
// EXIF blocks that can include the GPS position, device model and capture time; a proof photo
// should carry none of that. Pixel data is copied unchanged.
package imagemeta

import (
	"bytes"
	"encoding/binary"
	"errors"
	"hash/crc32"
)

var ErrMalformed = errors.New("imagemeta: malformed image")

// Strip returns the image without metadata segments. contentType is "image/jpeg" or "image/png".
func Strip(contentType string, data []byte) ([]byte, error) {
	switch contentType {
	case "image/jpeg":
		return stripJPEG(data)
	case "image/png":
		return stripPNG(data)
	default:
		return nil, errors.New("imagemeta: unsupported type " + contentType)
	}
}

// stripJPEG drops APP1–APP15 (EXIF, XMP, IPTC, vendor data) and COM segments before the image
// data. APP0 (JFIF) is kept; it holds only density and version.
func stripJPEG(b []byte) ([]byte, error) {
	if len(b) < 4 || b[0] != 0xFF || b[1] != 0xD8 {
		return nil, ErrMalformed
	}
	out := bytes.NewBuffer(make([]byte, 0, len(b)))
	out.Write(b[:2])
	i := 2
	for i < len(b) {
		if b[i] != 0xFF {
			return nil, ErrMalformed
		}
		// Fill bytes (0xFF padding) are allowed before a marker.
		for i < len(b) && b[i] == 0xFF {
			i++
		}
		if i >= len(b) {
			return nil, ErrMalformed
		}
		marker := b[i]
		i++
		switch {
		case marker == 0xD9: // EOI without image data
			out.Write([]byte{0xFF, marker})
			return out.Bytes(), nil
		case marker >= 0xD0 && marker <= 0xD7, marker == 0x01: // standalone markers
			out.Write([]byte{0xFF, marker})
			continue
		}
		if i+2 > len(b) {
			return nil, ErrMalformed
		}
		n := int(binary.BigEndian.Uint16(b[i : i+2]))
		if n < 2 || i+n > len(b) {
			return nil, ErrMalformed
		}
		seg := b[i : i+n]
		i += n
		drop := (marker >= 0xE1 && marker <= 0xEF) || marker == 0xFE
		if !drop {
			out.Write([]byte{0xFF, marker})
			out.Write(seg)
		}
		if marker == 0xDA { // start of scan: the rest is entropy-coded data up to EOI
			out.Write(b[i:])
			return out.Bytes(), nil
		}
	}
	return nil, ErrMalformed
}

var pngSig = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}

// pngDrop are ancillary chunks that carry text, EXIF or timestamps.
var pngDrop = map[string]bool{"eXIf": true, "tEXt": true, "zTXt": true, "iTXt": true, "tIME": true}

func stripPNG(b []byte) ([]byte, error) {
	if len(b) < len(pngSig) || !bytes.Equal(b[:len(pngSig)], pngSig) {
		return nil, ErrMalformed
	}
	out := bytes.NewBuffer(make([]byte, 0, len(b)))
	out.Write(pngSig)
	i := len(pngSig)
	for i+12 <= len(b) {
		n := int(binary.BigEndian.Uint32(b[i : i+4]))
		if n < 0 || i+12+n > len(b) {
			return nil, ErrMalformed
		}
		typ := string(b[i+4 : i+8])
		chunk := b[i : i+12+n]
		if crc32.ChecksumIEEE(b[i+4:i+8+n]) != binary.BigEndian.Uint32(b[i+8+n:i+12+n]) {
			return nil, ErrMalformed
		}
		if !pngDrop[typ] {
			out.Write(chunk)
		}
		i += 12 + n
		if typ == "IEND" {
			return out.Bytes(), nil
		}
	}
	return nil, ErrMalformed
}
