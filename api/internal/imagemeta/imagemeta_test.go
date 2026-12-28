package imagemeta

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func sample() *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for x := 0; x < 8; x++ {
		for y := 0; y < 8; y++ {
			img.Set(x, y, color.RGBA{uint8(x * 30), uint8(y * 30), 90, 255})
		}
	}
	return img
}

func TestStripJPEGRemovesExifAndComments(t *testing.T) {
	var enc bytes.Buffer
	if err := jpeg.Encode(&enc, sample(), nil); err != nil {
		t.Fatal(err)
	}
	src := enc.Bytes()
	exif := append([]byte("Exif\x00\x00"), []byte("GPS -37.80 144.96 secret")...)
	app1 := append([]byte{0xFF, 0xE1, 0, 0}, exif...)
	binary.BigEndian.PutUint16(app1[2:4], uint16(len(exif)+2))
	com := append([]byte{0xFF, 0xFE, 0, 0}, []byte("camera serial 123")...)
	binary.BigEndian.PutUint16(com[2:4], uint16(len("camera serial 123")+2))
	withMeta := append(append(append([]byte{}, src[:2]...), append(app1, com...)...), src[2:]...)

	out, err := Strip("image/jpeg", withMeta)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(out, []byte("GPS")) || bytes.Contains(out, []byte("serial")) {
		t.Fatal("metadata survived")
	}
	if _, err := jpeg.Decode(bytes.NewReader(out)); err != nil {
		t.Fatalf("stripped JPEG does not decode: %v", err)
	}
}

func chunk(typ string, data []byte) []byte {
	c := make([]byte, 8, 12+len(data))
	binary.BigEndian.PutUint32(c[0:4], uint32(len(data)))
	copy(c[4:8], typ)
	c = append(c, data...)
	crc := crc32.ChecksumIEEE(c[4:])
	return binary.BigEndian.AppendUint32(c, crc)
}

func TestStripPNGRemovesTextAndExif(t *testing.T) {
	var enc bytes.Buffer
	if err := png.Encode(&enc, sample()); err != nil {
		t.Fatal(err)
	}
	src := enc.Bytes()
	// Insert text and eXIf chunks right after IHDR (8 signature + 25 IHDR bytes).
	ihdrEnd := 8 + 25
	extra := append(chunk("tEXt", []byte("Location\x00Fitzroy")), chunk("eXIf", []byte("MM\x00*GPS"))...)
	withMeta := append(append(append([]byte{}, src[:ihdrEnd]...), extra...), src[ihdrEnd:]...)
	out, err := Strip("image/png", withMeta)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(out, []byte("Fitzroy")) || bytes.Contains(out, []byte("GPS")) {
		t.Fatal("metadata survived")
	}
	if _, err := png.Decode(bytes.NewReader(out)); err != nil {
		t.Fatalf("stripped PNG does not decode: %v", err)
	}
}

func TestStripRejectsMalformed(t *testing.T) {
	for _, tc := range []struct{ ct, data string }{
		{"image/jpeg", "\xFF\xD8\xFF\xE1\xFF\xFF"},
		{"image/jpeg", "not a jpeg"},
		{"image/png", "\x89PNG\r\n\x1a\n\x00\x00\x00\x10IHDR"},
	} {
		if _, err := Strip(tc.ct, []byte(tc.data)); err == nil {
			t.Errorf("%q accepted", tc.data)
		}
	}
}
