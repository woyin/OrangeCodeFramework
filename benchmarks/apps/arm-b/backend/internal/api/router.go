package api

import (
	"net/http"
	"os"
	"sync"

	"github.com/gin-gonic/gin"

	"github.com/orangecms/arm-b/backend/internal/httpx"
)

// apiBasePath is the frozen base path of the CMS contract.
const apiBasePath = "/api/v1"

// configureGin switches Gin out of its debug mode unless the operator pins
// GIN_MODE explicitly, so the router never writes framework debug output into
// the service logs. Gin stores its mode in a package global, hence OnceFunc.
var configureGin = sync.OnceFunc(func() {
	if os.Getenv(gin.EnvGinMode) == "" {
		gin.SetMode(gin.ReleaseMode)
	}
})

// newRouter builds the Gin engine that owns routing. Handlers remain plain
// net/http functions: the engine only selects the handler and publishes the
// matched path parameters on the request through Request.SetPathValue, so the
// existing handlers and validators keep reading r.PathValue(name).
func (s *Server) newRouter() *gin.Engine {
	configureGin()
	engine := gin.New()

	// Recovery, request identifiers and access logging stay in the surrounding
	// net/http middleware chain so those semantics are identical for every
	// route, including the 404 and 405 fallbacks.
	engine.HandleMethodNotAllowed = true
	// The contract answers unknown paths and methods with the problem envelope.
	// Gin's redirect helpers would turn those into 301/308 responses instead.
	engine.RedirectTrailingSlash = false
	engine.RedirectFixedPath = false
	// Trust no proxy header: client addresses must come from the transport so
	// X-Forwarded-For cannot influence the login rate limiter.
	if err := engine.SetTrustedProxies(nil); err != nil {
		s.logger.Warn("trusted proxy configuration rejected", "error", err)
	}

	engine.NoRoute(handle(s.handleNotFound))
	engine.NoMethod(handle(s.handleMethodNotAllowed))

	router := engine.Group(apiBasePath, publishPathValues)

	router.GET("/health/live", handle(s.handleLive))
	router.HEAD("/health/live", handle(s.handleLive))
	router.GET("/health/ready", handle(s.handleReady))
	router.HEAD("/health/ready", handle(s.handleReady))

	router.POST("/auth/login", handle(s.handleLogin))
	router.POST("/auth/logout", handle(s.handleLogout))
	router.GET("/me", handle(s.handleMe))
	router.HEAD("/me", handle(s.handleMe))

	router.GET("/public/articles", handle(s.handleListPublicArticles))
	router.HEAD("/public/articles", handle(s.handleListPublicArticles))
	router.GET("/public/articles/:slug", handle(s.handleGetPublicArticle))
	router.HEAD("/public/articles/:slug", handle(s.handleGetPublicArticle))
	router.GET("/public/categories", handle(s.handleListPublicCategories))
	router.HEAD("/public/categories", handle(s.handleListPublicCategories))

	router.GET("/articles", handle(s.handleListArticles))
	router.HEAD("/articles", handle(s.handleListArticles))
	router.POST("/articles", handle(s.handleCreateArticle))
	router.GET("/articles/:id", handle(s.handleGetArticle))
	router.HEAD("/articles/:id", handle(s.handleGetArticle))
	router.PUT("/articles/:id", handle(s.handleUpdateArticle))
	router.PATCH("/articles/:id", handle(s.handleUpdateArticle))
	router.DELETE("/articles/:id", handle(s.handleDeleteArticle))
	router.POST("/articles/:id/transition", handle(s.handleTransitionArticle))
	router.GET("/articles/:id/revisions", handle(s.handleListRevisions))
	router.HEAD("/articles/:id/revisions", handle(s.handleListRevisions))
	router.POST("/articles/:id/revisions/:version/restore", handle(s.handleRestoreRevision))

	router.GET("/categories", handle(s.handleListCategories))
	router.HEAD("/categories", handle(s.handleListCategories))
	router.POST("/categories", handle(s.handleCreateCategory))
	router.PUT("/categories/:id", handle(s.handleUpdateCategory))
	router.PATCH("/categories/:id", handle(s.handleUpdateCategory))
	router.DELETE("/categories/:id", handle(s.handleDeleteCategory))

	router.GET("/users", handle(s.handleListUsers))
	router.HEAD("/users", handle(s.handleListUsers))
	router.POST("/users", handle(s.handleCreateUser))
	router.PATCH("/users/:id", handle(s.handleSetUserActive))

	router.GET("/audit", handle(s.handleListAudit))
	router.HEAD("/audit", handle(s.handleListAudit))

	return engine
}

// publishPathValues copies the Gin route parameters onto the request so the
// handlers and the validators keep using Request.PathValue.
func publishPathValues(c *gin.Context) {
	for _, param := range c.Params {
		c.Request.SetPathValue(param.Key, param.Value)
	}
}

// handle adapts a net/http handler to Gin. Gin's ResponseWriter implements
// http.ResponseWriter, so the handler writes the same bytes it always did.
func handle(next http.HandlerFunc) gin.HandlerFunc {
	return func(c *gin.Context) {
		next(c.Writer, c.Request)
	}
}

// handleMethodNotAllowed answers a known path with an unsupported method. Gin
// routes HEAD separately from GET, so both are registered above to keep the
// probe behaviour the standard library router provides.
func (s *Server) handleMethodNotAllowed(w http.ResponseWriter, r *http.Request) {
	problem(w, r, http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed,
		"the method is not allowed for this route")
}
