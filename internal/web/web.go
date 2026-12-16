package web

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
)

type asset struct {
	raw   []byte
	etag  string
	ctype string
}

// EmbeddedServer serves static files from an embed.FS with SHA-256 ETags and sync.Map caching.
type EmbeddedServer struct {
	fs    fs.FS
	cache sync.Map
}

func NewEmbeddedServer(assets fs.FS) *EmbeddedServer {
	return &EmbeddedServer{fs: assets}
}

func (s *EmbeddedServer) load(name string) (*asset, error) {
	if cached, ok := s.cache.Load(name); ok {
		return cached.(*asset), nil
	}
	raw, err := fs.ReadFile(s.fs, name)
	if err != nil {
		return nil, err
	}

	ext := strings.ToLower(path.Ext(name))
	var ctype string
	switch ext {
	case ".html":
		ctype = "text/html; charset=utf-8"
	case ".js", ".mjs":
		ctype = "application/javascript; charset=utf-8"
	case ".css":
		ctype = "text/css; charset=utf-8"
	default:
		ctype = mime.TypeByExtension(ext)
		if ctype == "" {
			ctype = "application/octet-stream"
		}
	}

	sum := sha256.Sum256(raw)
	a := &asset{
		raw:   raw,
		etag:  `"` + hex.EncodeToString(sum[:8]) + `"`,
		ctype: ctype,
	}
	s.cache.Store(name, a)
	return a, nil
}

func (s *EmbeddedServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	if clean == "/" {
		clean = "/index.html"
	}
	rel := strings.TrimPrefix(clean, "/")
	a, err := s.load(rel)
	if err != nil {
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Content-Type", a.ctype)
	w.Header().Set("ETag", a.etag)
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("CDN-Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	http.ServeContent(w, r, rel, time.Time{}, bytes.NewReader(a.raw))
}
