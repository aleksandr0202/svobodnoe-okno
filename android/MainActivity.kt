package ru.svobodnoeokno.admin

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.http.SslError
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import org.json.JSONObject

/**
 * Админ-панель «Свободное Окно» в WebView.
 * Открывает admin.html с GitHub Pages, запоминает PIN на устройстве
 * (SharedPreferences) и подставляет его при следующем запуске.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var errorBox: LinearLayout
    private lateinit var errorText: TextView
    private lateinit var progress: ProgressBar

    private val prefs by lazy { getSharedPreferences("so_admin", Context.MODE_PRIVATE) }

    companion object {
        private const val START_URL = "https://aleksandr0202.github.io/svobodnoe-okno/admin.html"
        private const val ALLOWED_HOST = "aleksandr0202.github.io"
        private const val KEY_PIN = "pin"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val bg = Color.parseColor("#0b0e14")
        val root = FrameLayout(this)
        root.setBackgroundColor(bg)

        web = WebView(this)
        web.setBackgroundColor(bg)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = userAgentString + " SOAdminApp/1.0"
        }
        web.addJavascriptInterface(Host(), "SOAndroid")

        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        progress.max = 100
        progress.visibility = View.GONE

        web.webViewClient = object : WebViewClient() {

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                val host = u.host ?: ""
                if (host.endsWith(ALLOWED_HOST)) return false
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, u))
                } catch (e: Exception) {
                    // браузер не найден — просто игнорируем
                }
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                errorBox.visibility = View.GONE
                progress.visibility = View.VISIBLE
            }

            override fun onPageFinished(view: WebView, url: String?) {
                progress.visibility = View.GONE
                injectAuth(view)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (request.isForMainFrame) {
                    showError("Нет соединения с сервером.\nПроверьте интернет и попробуйте ещё раз.")
                }
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
                showError("Не удалось установить защищённое соединение.")
            }
        }

        root.addView(
            web,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        root.addView(
            progress,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(4))
        )

        errorBox = LinearLayout(this)
        errorBox.orientation = LinearLayout.VERTICAL
        errorBox.gravity = Gravity.CENTER
        errorBox.setBackgroundColor(bg)
        errorBox.visibility = View.GONE

        errorText = TextView(this)
        errorText.setTextColor(Color.parseColor("#eef1f6"))
        errorText.textSize = 16f
        errorText.gravity = Gravity.CENTER
        errorText.setPadding(dp(24), 0, dp(24), dp(18))

        val retry = Button(this)
        retry.text = "Повторить"
        retry.setOnClickListener {
            errorBox.visibility = View.GONE
            web.reload()
        }

        errorBox.addView(errorText)
        errorBox.addView(retry)

        root.addView(
            errorBox,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )

        setContentView(root)

        if (savedInstanceState == null) {
            web.loadUrl(START_URL)
        } else {
            web.restoreState(savedInstanceState)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    /** Подстановка сохранённого PIN и запоминание нового после входа. */
    private fun injectAuth(view: WebView) {
        val pin = prefs.getString(KEY_PIN, "") ?: ""
        val quotedPin = JSONObject.quote(pin)

        val js = """
            (function () {
              function call(fn, arg) {
                try {
                  if (!window.SOAndroid || !SOAndroid[fn]) return;
                  if (arg === undefined) SOAndroid[fn](); else SOAndroid[fn](arg);
                } catch (e) {}
              }
              try {
                var saved = sessionStorage.getItem('so_admin_pin') || '';
                if (saved) call('savePin', saved);
              } catch (e) {}
              var login = document.getElementById('login-screen');
              var input = document.getElementById('pin');
              var form = document.getElementById('login-form');
              var pref = $quotedPin;
              if (pref && login && !login.hidden && input && form && !input.value) {
                input.value = pref;
                try { form.dispatchEvent(new Event('submit', {cancelable: true, bubbles: true})); } catch (e) {}
              }
              var out = document.getElementById('logout-btn');
              if (out && !out.dataset.soBound) {
                out.dataset.soBound = '1';
                out.addEventListener('click', function () { call('clearPin'); });
              }
            })();
        """.trimIndent()

        view.evaluateJavascript(js, null)
    }

    private fun showError(message: String) {
        errorText.text = message
        errorBox.visibility = View.VISIBLE
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    /** Мост для JS: сохранить/очистить PIN на устройстве. */
    inner class Host {
        @JavascriptInterface
        fun savePin(pin: String?) {
            if (pin.isNullOrBlank()) return
            prefs.edit().putString(KEY_PIN, pin).apply()
        }

        @JavascriptInterface
        fun clearPin() {
            prefs.edit().remove(KEY_PIN).apply()
        }
    }
}
