"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";

const CITIES = ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"];
const DIETS = [
  { value: "veg", label: "Vegetarian" },
  { value: "jain", label: "Jain" },
  { value: "eggetarian", label: "Eggetarian" },
  { value: "nonveg", label: "Non-Veg" },
];

export default function ProfilePage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [city, setCity] = useState("Bengaluru");
  const [addressText, setAddressText] = useState("");
  const [latRaw, setLatRaw] = useState("");
  const [lngRaw, setLngRaw] = useState("");
  const [diet, setDiet] = useState("veg");
  const [allergensRaw, setAllergensRaw] = useState("");
  const [untracked, setUntracked] = useState<string[]>([]);
  const [budgetRaw, setBudgetRaw] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/profile")
      .then(async (res) => {
        if (res.status === 401) {
          router.replace("/login");
          return;
        }
        const data = await res.json();
        if (!active || !res.ok) return;
        const p = data.profile;
        setEmail(p.email ?? "");
        setDisplayName(p.display_name ?? "");
        setCity(p.city ?? "Bengaluru");
        setAddressText(p.address_text ?? "");
        setLatRaw(String(p.address_lat ?? ""));
        setLngRaw(String(p.address_lng ?? ""));
        setDiet(p.diet ?? "veg");
        setAllergensRaw((p.allergens ?? []).join(", "));
        setUntracked(p.untracked_allergens ?? []);
        setBudgetRaw(p.default_budget_inr != null ? String(p.default_budget_inr) : "");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [router]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    setSaving(true);
    try {
      const allergens = allergensRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const payload: Record<string, unknown> = {
        display_name: displayName.trim() || null,
        city,
        address_text: addressText.trim(),
        diet,
        allergens,
        default_budget_inr: budgetRaw.trim() ? Number(budgetRaw) : null,
      };
      if (latRaw.trim() && lngRaw.trim()) {
        payload.address_lat = Number(latRaw);
        payload.address_lng = Number(lngRaw);
      }

      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data?.error?.message ?? "Failed to update profile.");
        return;
      }
      const p = data.profile;
      setAddressText(p.address_text ?? "");
      setLatRaw(String(p.address_lat ?? ""));
      setLngRaw(String(p.address_lng ?? ""));
      setAllergensRaw((p.allergens ?? []).join(", "));
      setUntracked(p.untracked_allergens ?? []);
      setMessage("Profile saved. Any pending order confirmation has been cancelled.");
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function onLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  if (loading) {
    return (
      <main className="auth-wrap">
        <div className="card auth-card">Loading profile...</div>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="row">
          <Link href="/" className="brand">
            Twiggy Genie
          </Link>
          <span className="muted">Profile</span>
        </div>
        <div className="row">
          <Link href="/" className="btn btn-sm">
            Back to Genie
          </Link>
          <button type="button" className="btn btn-sm" onClick={onLogout}>
            Sign out
          </button>
        </div>
      </header>

      <main className="auth-wrap" style={{ minHeight: "calc(100vh - 64px)" }}>
        <div className="card auth-card" style={{ maxWidth: 520 }}>
          <h1>Your Profile</h1>
          <p className="muted" style={{ marginTop: 0, marginBottom: 14 }}>
            Signed in as <strong>{email}</strong>. Changing your profile cancels any pending order confirmation.
          </p>

          {error && <div className="banner banner-err">{error}</div>}
          {message && <div className="banner banner-ok">{message}</div>}
          {untracked.length > 0 && (
            <div className="banner banner-warn">
              Untracked allergen(s) saved: <strong>{untracked.join(", ")}</strong>. Genie will fail closed on dishes because the catalog cannot verify these allergens.
            </div>
          )}

          <form onSubmit={onSubmit}>
            <div className="field">
              <label htmlFor="display_name">Name</label>
              <input
                id="display_name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="city">City</label>
                <select id="city" value={city} onChange={(e) => setCity(e.target.value)}>
                  {CITIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="diet">Diet</label>
                <select id="diet" value={diet} onChange={(e) => setDiet(e.target.value)}>
                  {DIETS.map((d) => (
                    <option key={d.value} value={d.value}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="field">
              <label htmlFor="address">Address</label>
              <input
                id="address"
                type="text"
                required
                value={addressText}
                onChange={(e) => setAddressText(e.target.value)}
              />
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="lat">Latitude</label>
                <input
                  id="lat"
                  type="number"
                  step="any"
                  value={latRaw}
                  onChange={(e) => setLatRaw(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="lng">Longitude</label>
                <input
                  id="lng"
                  type="number"
                  step="any"
                  value={lngRaw}
                  onChange={(e) => setLngRaw(e.target.value)}
                />
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="allergens">Allergens (comma-separated)</label>
                <input
                  id="allergens"
                  type="text"
                  placeholder="e.g. peanut, dairy, fish"
                  value={allergensRaw}
                  onChange={(e) => setAllergensRaw(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="budget">Default budget (₹, blank = none)</label>
                <input
                  id="budget"
                  type="number"
                  min={1}
                  value={budgetRaw}
                  onChange={(e) => setBudgetRaw(e.target.value)}
                />
              </div>
            </div>

            <button type="submit" className="btn btn-primary" style={{ width: "100%" }} disabled={saving}>
              {saving ? "Saving..." : "Save profile"}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
