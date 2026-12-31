// Where we serve, which partner a service happens at, and which times are open.
import { config } from '../config.ts';
import type { ServiceType } from '../contract/enums.ts';
import { AppError } from '../contract/errors.ts';
import { one, rows, type Db } from '../lib/db.ts';
import { km } from '../lib/geo.ts';
import { isUuid } from '../lib/http.ts';
import { settings, type Settings } from '../lib/settings.ts';
import { addDays, istDay, istInstant, plusMinutes } from '../lib/time.ts';
import { holidaysOf, hoursOn } from './shop.ts';

export interface Place { lat: number; lng: number; localityId: string | null; addressId: string | null }

export async function locate(q: Db, at: { lat: number; lng: number }) {
  // A box search on the index first, so this stays quick with thousands of localities.
  for (const degrees of [0.05, 0.25, 1]) {
    const list = await rows(q, 'SELECT * FROM localities WHERE active AND lat BETWEEN $1 AND $2 AND lng BETWEEN $3 AND $4', [at.lat - degrees, at.lat + degrees, at.lng - degrees, at.lng + degrees]);
    if (list.length) return list.sort((a, b) => km(at.lat, at.lng, a.lat, a.lng) - km(at.lat, at.lng, b.lat, b.lng))[0];
  }
  return undefined;
}

export async function partnersNear(q: Db, lat: number, lng: number, withinKm: number) {
  const dLat = withinKm / 111;
  const dLng = withinKm / (111 * Math.cos((lat * Math.PI) / 180));
  const list = await rows(q, "SELECT p.*, l.name AS locality_name FROM partners p JOIN localities l ON l.id = p.locality_id WHERE p.status = 'active' AND p.lat BETWEEN $1 AND $2 AND p.lng BETWEEN $3 AND $4", [lat - dLat, lat + dLat, lng - dLng, lng + dLng]);
  return list.map((p) => ({ ...p, km: km(lat, lng, p.lat, p.lng) })).filter((p) => p.km <= withinKm).sort((a, b) => a.km - b.km);
}

/** A saved address, a chosen locality or raw coordinates, in that order. */
export async function placeFrom(q: Db, userId: string | undefined, input: { addressId?: string; localityId?: string; lat?: number; lng?: number }): Promise<Place | null> {
  if (input.addressId) {
    if (!userId || !isUuid(input.addressId)) throw new AppError('NOT_FOUND', 'No such address.');
    const a = await one(q, 'SELECT a.*, l.lat AS llat, l.lng AS llng FROM addresses a LEFT JOIN localities l ON l.id = a.locality_id WHERE a.id = $1 AND a.user_id = $2 AND a.deleted_at IS NULL', [input.addressId, userId]);
    if (!a) throw new AppError('NOT_FOUND', 'No such address.');
    let lat = a.lat ?? a.llat;
    let lng = a.lng ?? a.llng;
    if (lat == null) {
      const byPin = await one(q, 'SELECT lat, lng FROM localities WHERE pin = $1 AND active LIMIT 1', [a.pin]);
      if (!byPin) throw new AppError('NOT_SERVICEABLE');
      ({ lat, lng } = byPin);
    }
    return { lat, lng, localityId: a.locality_id, addressId: a.id };
  }
  if (input.lat !== undefined && input.lng !== undefined) return { lat: input.lat, lng: input.lng, localityId: input.localityId ?? null, addressId: null };
  if (input.localityId) {
    const l = await one(q, 'SELECT * FROM localities WHERE id = $1 AND active', [input.localityId]);
    if (!l) throw new AppError('NOT_SERVICEABLE');
    return { lat: l.lat, lng: l.lng, localityId: l.id, addressId: null };
  }
  return null;
}

/** The partner whose calendar is used for a slot list before anything is in the cart. */
export async function routePartner(q: Db, userId: string | undefined, service: ServiceType, input: any) {
  const place = await placeFrom(q, userId, input);
  const list = place ? await partnersNear(q, place.lat, place.lng, 100) : await rows(q, "SELECT * FROM partners WHERE status = 'active' AND city = $1 ORDER BY id", [config.city]);
  const partner = service === 'pickup' ? list.find((p: any) => p.does_pickup) : list[0];
  if (!partner) throw new AppError('NOT_SERVICEABLE');
  return partner;
}

export const slotStart = (date: string, slot: string) => istInstant(date, slot.slice(0, 5));

/**
 * Delivery uses windows plus "asap"; the others use fixed times with a capacity per partner.
 * A same-day time must start at least the buffer after now (client change 2).
 */
export async function slotList(q: Db, partner: any, service: ServiceType, date: string, now = new Date()) {
  const s = await settings(q);
  const today = istDay(now);
  const earliest = plusMinutes(now, s.same_day_buffer_minutes);
  const closedDay = date < today || date > addDays(today, s.booking_days_ahead);
  const booked = new Map((await rows(q, 'SELECT slot, booked FROM slot_bookings WHERE partner_id = $1 AND date = $2', [partner.id, date])).map((r) => [r.slot, r.booked]));
  const slots = service === 'delivery' ? [...(date === today ? ['asap'] : []), ...s.delivery_windows] : s.visit_slots;
  const hours = (await holidaysOf(q, partner.id)).has(date) ? null : hoursOn(partner, date);
  const paused: Date | null = partner.paused_until;
  return slots.map((time: string) => {
    let reason: 'full' | 'too_soon' | 'closed' | null = closedDay || !hours ? 'closed' : null;
    const opens = istInstant(date, hours?.from ?? '00:00');
    const closes = istInstant(date, hours?.to ?? '00:00');
    if (!reason && time === 'asap') {
      if (earliest >= closes || (paused && paused > earliest)) reason = 'closed';
    } else if (!reason) {
      const [from, to] = time.split('-');
      const start = istInstant(date, from!);
      const end = to ? istInstant(date, to) : start;
      // A shop that has closed for now takes nothing that would start before it reopens.
      if (start < opens || start >= closes || (paused && (to ? end : start) <= paused)) reason = 'closed';
      else if (paused && !to && start < paused) reason = 'closed';
      // A window is usable while there is still room to deliver inside it.
      else if (to ? end <= earliest : start < earliest) reason = 'too_soon';
      else if (service !== 'delivery' && (booked.get(time) ?? 0) >= partner.slot_capacity) reason = 'full';
    }
    const label = time === 'asap' ? `As soon as possible (from ${s.same_day_buffer_minutes} minutes after payment)` : time;
    return { time, label, available: reason === null, reason };
  });
}

/** Whether anything can leave that shop on that day. */
export async function openOn(q: Db, partner: any, date: string): Promise<boolean> {
  const h = (await holidaysOf(q, partner.id)).has(date) ? null : hoursOn(partner, date);
  return !!h && !(partner.paused_until && partner.paused_until >= istInstant(date, h.to));
}

export async function checkSlot(q: Db, partner: any, service: ServiceType, date: string, slot: string, now = new Date()) {
  const found = (await slotList(q, partner, service, date, now)).find((x) => x.time === slot);
  if (found?.available) return;
  if (found?.reason === 'too_soon') throw new AppError('SLOT_TOO_SOON');
  throw new AppError('SLOT_UNAVAILABLE');
}

/** Counts a booking against capacity in one statement, so two people cannot take the last bay. */
export async function bookSlot(q: Db, partnerId: string, date: string, slot: string): Promise<void> {
  const ok = await one(q, `INSERT INTO slot_bookings (partner_id, date, slot, booked) VALUES ($1,$2,$3,1)
    ON CONFLICT (partner_id, date, slot) DO UPDATE SET booked = slot_bookings.booked + 1
    WHERE slot_bookings.booked < (SELECT slot_capacity FROM partners WHERE id = $1) RETURNING booked`, [partnerId, date, slot]);
  if (!ok) throw new AppError('SLOT_UNAVAILABLE');
}
export async function freeSlot(q: Db, partnerId: string, date: string, slot: string): Promise<void> {
  await q.query('UPDATE slot_bookings SET booked = greatest(booked - 1, 0) WHERE partner_id = $1 AND date = $2 AND slot = $3', [partnerId, date, slot]);
}

/** Next slot that still meets the buffer, used when payment lands too late for the chosen one. */
export async function nextSlot(q: Db, partner: any, service: ServiceType, date: string, now = new Date()) {
  const s = await settings(q);
  for (let i = 0; i <= s.booking_days_ahead; i++) {
    const day = addDays(date, i);
    const free = (await slotList(q, partner, service, day, now)).find((x) => x.available);
    if (free) return { date: day, slot: free.time };
  }
  return null;
}

/** The only description of a dealer a customer ever receives (client changes 7, 8, 12). */
export function publicPartner(p: any, s: Settings) {
  return {
    id: p.id, label: 'Service partner', locality: p.locality_name ?? '', address: p.address, phone: p.phone, whatsapp: p.whatsapp,
    lat: p.lat, lng: p.lng, openHours: p.open_hours,
    sellerDetails: s.disclose_seller_details ? { legalName: p.legal_name, gstin: p.gstin } : null,
  };
}
