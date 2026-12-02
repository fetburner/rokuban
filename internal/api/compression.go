package api

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

const minJSONCompressionSize = 1024

// jsonCompression は生成 API の JSON 応答だけを圧縮する。
// Mounter の SSE・メディア経路は生成 API グループの外にあるため対象にならない。
func jsonCompression(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cw := &jsonCompressionWriter{writer: w, request: r, status: http.StatusOK}
		next.ServeHTTP(cw, r)
		cw.finish()
	})
}

type jsonCompressionWriter struct {
	writer     http.ResponseWriter
	request    *http.Request
	status     int
	statusSet  bool
	committed  bool
	rejected   bool
	buffer     bytes.Buffer
	gzipWriter *gzip.Writer
	output     []byte
}

func (w *jsonCompressionWriter) Header() http.Header { return w.writer.Header() }

func (w *jsonCompressionWriter) Unwrap() http.ResponseWriter { return w.writer }

func (w *jsonCompressionWriter) WriteHeader(status int) {
	if status < 200 && status != http.StatusSwitchingProtocols {
		w.writer.WriteHeader(status)
		return
	}
	if w.statusSet {
		return
	}
	w.status, w.statusSet = status, true
}

func (w *jsonCompressionWriter) Write(p []byte) (int, error) {
	if !w.statusSet {
		w.statusSet = true
	}
	if w.status == http.StatusNoContent || w.status == http.StatusNotModified || w.status == http.StatusSwitchingProtocols || w.rejected {
		return len(p), nil
	}
	if w.committed {
		if w.gzipWriter != nil {
			return w.gzipWriter.Write(p)
		}
		return w.writer.Write(p)
	}
	if _, err := w.buffer.Write(p); err != nil {
		return 0, err
	}
	if w.request.Method != http.MethodHead && w.buffer.Len() > minJSONCompressionSize {
		if err := w.commitStreaming(); err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

func (w *jsonCompressionWriter) Flush() {
	if !w.committed && !w.rejected {
		if err := w.commitStreaming(); err != nil {
			return
		}
	}
	if w.gzipWriter != nil {
		_ = w.gzipWriter.Flush()
	}
	_ = http.NewResponseController(w.writer).Flush()
}

func (w *jsonCompressionWriter) finish() {
	if w.committed {
		if w.gzipWriter != nil {
			_ = w.gzipWriter.Close()
		}
		return
	}
	if w.status == http.StatusNoContent || w.status == http.StatusNotModified || w.status == http.StatusSwitchingProtocols {
		if isJSONContentType(w.Header().Get("Content-Type")) {
			addVary(w.Header())
		}
		w.writer.WriteHeader(w.status)
		return
	}
	if err := w.commitBuffered(); err != nil || w.rejected || w.request.Method == http.MethodHead {
		return
	}
	body := w.output
	if body == nil {
		body = w.buffer.Bytes()
	}
	_, _ = w.writer.Write(body)
}

func (w *jsonCompressionWriter) commitStreaming() error {
	if w.committed || w.rejected {
		return nil
	}
	if !w.statusSet {
		w.statusSet = true
	}
	header := w.Header()
	if !w.compressionEligible() {
		w.committed = true
		header.Del("Content-Length")
		w.writer.WriteHeader(w.status)
		if w.buffer.Len() > 0 {
			if _, err := w.writer.Write(w.buffer.Bytes()); err != nil {
				return err
			}
		}
		return nil
	}
	addVary(header)
	encoding, ok := w.jsonEncoding(w.buffer.Len(), true)
	if !ok {
		return w.writeNotAcceptable()
	}
	if encoding == "gzip" {
		header.Set("Content-Encoding", "gzip")
	} else {
		header.Del("Content-Encoding")
	}
	header.Del("Content-Length")
	w.writer.WriteHeader(w.status)
	w.committed = true
	if encoding == "gzip" {
		gz, err := gzip.NewWriterLevel(w.writer, gzip.BestSpeed)
		if err != nil {
			return fmt.Errorf("creating gzip writer: %w", err)
		}
		w.gzipWriter = gz
		_, err = w.gzipWriter.Write(w.buffer.Bytes())
		return err
	}
	if w.buffer.Len() > 0 {
		_, err := w.writer.Write(w.buffer.Bytes())
		return err
	}
	return nil
}

func (w *jsonCompressionWriter) commitBuffered() error {
	if !w.statusSet {
		w.statusSet = true
	}
	if !w.compressionEligible() {
		w.committed = true
		w.Header().Set("Content-Length", strconv.Itoa(w.buffer.Len()))
		w.writer.WriteHeader(w.status)
		return nil
	}
	addVary(w.Header())
	encoding, ok := w.jsonEncoding(w.buffer.Len(), false)
	if !ok {
		return w.writeNotAcceptable()
	}
	if encoding == "gzip" {
		encoded, err := gzipBytes(w.buffer.Bytes())
		if err != nil {
			return err
		}
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(encoded)))
		w.output = encoded
	} else {
		w.Header().Del("Content-Encoding")
		w.Header().Set("Content-Length", strconv.Itoa(w.buffer.Len()))
	}
	w.committed = true
	w.writer.WriteHeader(w.status)
	return nil
}

func (w *jsonCompressionWriter) compressionEligible() bool {
	return isJSONContentType(w.Header().Get("Content-Type")) && w.Header().Get("Content-Encoding") == ""
}

func (w *jsonCompressionWriter) jsonEncoding(size int, streaming bool) (string, bool) {
	available := []string{"gzip", "identity"}
	if len(w.request.Header.Values("Range")) > 0 {
		available = []string{"identity"}
	}
	encoding, ok := selectContentEncoding(w.request.Header, available)
	if !ok {
		return "", false
	}
	if encoding == "gzip" && !streaming && size < minJSONCompressionSize && !gzipPreferredOverIdentity(w.request.Header) {
		encoding = "identity"
	}
	if encoding == "identity" && identityQuality(w.request.Header) == 0 {
		return "", false
	}
	return encoding, true
}

func (w *jsonCompressionWriter) writeNotAcceptable() error {
	w.rejected = true
	w.committed = true
	header := w.Header()
	header.Del("Content-Encoding")
	header.Set("Content-Type", "application/json")
	header.Set("Cache-Control", "no-store")
	addVary(header)
	body := []byte("{\"error\":\"no acceptable content coding\"}\n")
	header.Set("Content-Length", strconv.Itoa(len(body)))
	w.writer.WriteHeader(http.StatusNotAcceptable)
	if w.request.Method != http.MethodHead {
		_, err := w.writer.Write(body)
		return err
	}
	return nil
}

func gzipBytes(data []byte) ([]byte, error) {
	var out bytes.Buffer
	writer, err := gzip.NewWriterLevel(&out, gzip.BestSpeed)
	if err != nil {
		return nil, fmt.Errorf("creating gzip writer: %w", err)
	}
	if _, err := writer.Write(data); err != nil {
		return nil, fmt.Errorf("compressing JSON response: %w", err)
	}
	if err := writer.Close(); err != nil {
		return nil, fmt.Errorf("finishing JSON compression: %w", err)
	}
	return out.Bytes(), nil
}

func isJSONContentType(value string) bool {
	mediaType := strings.ToLower(strings.TrimSpace(strings.SplitN(value, ";", 2)[0]))
	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")
}

func addVary(header http.Header) {
	for _, line := range header.Values("Vary") {
		for _, token := range strings.Split(line, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "Accept-Encoding") {
				return
			}
		}
	}
	header.Add("Vary", "Accept-Encoding")
}

// selectContentEncoding は Accept-Encoding の品質値を考慮して利用可能な表現を選ぶ。
// available の順序は同じ品質値の候補間のサーバー優先順位である。
func selectContentEncoding(header http.Header, available []string) (string, bool) {
	qualities, wildcard, present := parseAcceptEncoding(header.Values("Accept-Encoding"))
	best := ""
	bestQ := -1.0
	for _, coding := range available {
		q := 0.0
		switch coding {
		case "identity":
			if explicit, ok := qualities[coding]; ok {
				q = explicit
			} else if wildcard && qualities["*"] == 0 {
				q = 0
			} else {
				q = 1
			}
		case "gzip", "br":
			if explicit, ok := qualities[coding]; ok {
				q = explicit
			} else if wildcard {
				q = qualities["*"]
			}
		}
		// ヘッダが無いときは圧縮を選ばない（--compressed なしの curl が
		// Brotli / gzip の本体を受け取らないように）。identity の q は上の case で 1 になる。
		if !present && coding != "identity" {
			continue
		}
		if q > bestQ && q > 0 {
			best, bestQ = coding, q
		}
	}
	return best, best != ""
}

func identityQuality(header http.Header) float64 {
	qualities, wildcard, present := parseAcceptEncoding(header.Values("Accept-Encoding"))
	if !present {
		return 1
	}
	if q, ok := qualities["identity"]; ok {
		return q
	}
	if wildcard && qualities["*"] == 0 {
		return 0
	}
	return 1
}

func gzipPreferredOverIdentity(header http.Header) bool {
	qualities, wildcard, present := parseAcceptEncoding(header.Values("Accept-Encoding"))
	if !present {
		return false
	}
	gzipQ := 0.0
	if q, ok := qualities["gzip"]; ok {
		gzipQ = q
	} else if wildcard {
		gzipQ = qualities["*"]
	}
	identityQ := identityQuality(header)
	return gzipQ > identityQ || identityQ == 0 && gzipQ > 0
}

func parseAcceptEncoding(values []string) (qualities map[string]float64, wildcard, present bool) {
	qualities = make(map[string]float64)
	present = len(values) > 0
	for _, line := range values {
		for _, item := range strings.Split(line, ",") {
			parts := strings.Split(item, ";")
			coding := strings.ToLower(strings.TrimSpace(parts[0]))
			if coding == "" {
				continue
			}
			q := 1.0
			valid, qSeen := true, false
			for _, parameter := range parts[1:] {
				parameter = strings.TrimSpace(parameter)
				name, value, ok := strings.Cut(parameter, "=")
				if !ok {
					if strings.EqualFold(parameter, "q") {
						valid = false
					}
					continue
				}
				if !strings.EqualFold(strings.TrimSpace(name), "q") {
					continue
				}
				if qSeen {
					valid = false
					break
				}
				qSeen = true
				q, valid = parseQValue(strings.TrimSpace(value))
				if !valid {
					break
				}
			}
			if !valid {
				q = 0
			}
			if current, ok := qualities[coding]; !ok || q > current {
				qualities[coding] = q
			}
			if coding == "*" {
				wildcard = true
			}
		}
	}
	return qualities, wildcard, present
}

func parseQValue(value string) (float64, bool) {
	if value == "0" || value == "1" {
		return float64(value[0] - '0'), true
	}
	whole, fraction, ok := strings.Cut(value, ".")
	if !ok || whole != "0" && whole != "1" || len(fraction) > 3 {
		return 0, false
	}
	for _, digit := range fraction {
		if digit < '0' || digit > '9' || whole == "1" && digit != '0' {
			return 0, false
		}
	}
	if whole == "1" {
		return 1, true
	}
	q, err := strconv.ParseFloat(value, 64)
	return q, err == nil
}
