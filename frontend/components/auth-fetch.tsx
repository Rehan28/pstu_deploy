"use client"

import { API_ORIGIN } from "@/lib/api"

// The API requires a login token on every route except login and password
// reset. Rather than add the header to each page's fetch call, this wraps
// window.fetch once: requests to the API get "Authorization: Bearer <token>",
// and a 401 (missing or expired token) logs the user out and opens /login/.
//
// It runs when this module loads, before any page effect fetches data.

const SESSION_KEYS = ["token", "userId", "userRole", "userName", "userEmail", "userDepartment", "userOffice"]

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

function install() {
  const w = window as typeof window & { __authFetchInstalled?: boolean }
  if (w.__authFetchInstalled) return
  w.__authFetchInstalled = true

  const originalFetch = window.fetch.bind(window)

  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = requestUrl(input)
    // Only API calls; uploaded images under /uploads stay public.
    if (!url.startsWith(`${API_ORIGIN}/api/`)) return originalFetch(input, init)

    const token = localStorage.getItem("token")
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`)

    const response = await originalFetch(input, { ...init, headers })

    const isLogin = url.startsWith(`${API_ORIGIN}/api/users/login`)
    if (response.status === 401 && !isLogin) {
      SESSION_KEYS.forEach((key) => localStorage.removeItem(key))
      if (!window.location.pathname.startsWith("/login")) window.location.href = "/login/"
    }
    return response
  }
}

if (typeof window !== "undefined") install()

export default function AuthFetch() {
  return null
}
