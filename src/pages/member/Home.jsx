import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bell, Zap, BookOpen, Timer, HandHeart, CalendarDays, Compass, Flame,
  User, Calendar, MapPin, Clock, Heart, ChevronRight
} from 'lucide-react';
import { supabase } from '../../lib/supabaseClient';
import { useAuth } from '../../context/AuthContext';
import { getUserGroup } from '../../utils/groups';
import { friendlyError } from '../../utils/errors';
import PushPrompt from '../../components/common/PushPrompt';
import EventFlyerImage from '../../components/common/EventFlyerImage';
import BottomSheet from '../../components/common/BottomSheet';

const quickActions = [
  { icon: HandHeart, title: 'Growth', sub: 'Stay closer to God', color: 'var(--success)', to: '/growth' },
  { icon: BookOpen, title: 'Sermons', sub: 'Past messages', color: 'var(--primary)', to: '/sermons' },
  { icon: Timer, title: 'Prayer', sub: 'Start a session', color: 'var(--accent)', to: '/prayer' }
];

const pad = (n) => String(n).padStart(2, '0');

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatEventDate(value) {
  if (!value) return '';
  const d = new Date(`${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' });
}

function buildGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning 😊';
  if (hour < 17) return 'Good afternoon 😎';
  return 'Good evening 😴';
}

export default function Home() {
  const navigate = useNavigate();
  const { profile, user } = useAuth();

  const [sermon, setSermon] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [fade, setFade] = useState(true);

  // Greeting animation (frozen at mount so unrelated re-renders never restart it)
  const [greetingBase] = useState(buildGreeting);
  const [reduceMotion] = useState(() => (
    typeof window !== 'undefined'
    && window.matchMedia
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ));
  const [typedGreeting, setTypedGreeting] = useState(() => (reduceMotion ? buildGreeting() : ''));

  // Events
  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [eventsError, setEventsError] = useState('');
  const [eventsMode, setEventsMode] = useState('today');
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [interestCounts, setInterestCounts] = useState({});
  const [myInterests, setMyInterests] = useState({});
  const [interestBusy, setInterestBusy] = useState(false);

  const carouselRef = useRef(null);
  const [carouselIndex, setCarouselIndex] = useState(0);
  const [autoPause, setAutoPause] = useState(false);

  const firstName = (profile?.full_name || 'Friend').split(' ')[0];
  const initial = firstName.charAt(0).toUpperCase();

  useEffect(() => {
    if (reduceMotion) return undefined;

    const chars = Array.from(greetingBase);
    let index = 0;
    const timer = setInterval(() => {
      index += 1;
      setTypedGreeting(chars.slice(0, index).join(''));
      if (index >= chars.length) clearInterval(timer);
    }, 55);

    return () => clearInterval(timer);
  }, [greetingBase, reduceMotion]);

  const loadSermon = useCallback(async () => {
    setLoading(true);
    setError('');
    const groupId = getUserGroup(profile);

    // Get latest published sermon for user's group
    const { data: sermonData, error: sermonError } = await supabase
      .from('sermons')
      .select('*')
      .eq('group_id', groupId)
      .eq('status', 'published')
      .order('taught_on', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (sermonError) {
      setError(friendlyError(sermonError));
      setLoading(false);
      return;
    }

    if (!sermonData) {
      setSermon(null);
      setLoading(false);
      return;
    }

    // Get points for this sermon
    const { data: pointsData, error: pointsError } = await supabase
      .from('sermon_points')
      .select('*')
      .eq('sermon_id', sermonData.id)
      .order('day', { ascending: true })
      .order('session', { ascending: true });

    if (pointsError) {
      setError(friendlyError(pointsError));
      setLoading(false);
      return;
    }

    setSermon({ ...sermonData, points: pointsData || [] });
    setLoading(false);
  }, [profile]);

  useEffect(() => {
    if (!profile) return undefined;
    const timer = setTimeout(() => loadSermon(), 0);
    return () => clearTimeout(timer);
  }, [profile, loadSermon]);

  // Rotate points every 10s
  useEffect(() => {
    if (!sermon?.points || sermon.points.length < 2) return;

    const interval = setInterval(() => {
      setFade(false);
      setTimeout(() => {
        setActiveIndex((prev) => (prev + 1) % sermon.points.length);
        setFade(true);
      }, 300);
    }, 10000);

    return () => clearInterval(interval);
  }, [sermon]);

  // Load published events: today first, otherwise the next upcoming ones.
  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;

    const loadEvents = async () => {
      setEventsLoading(true);
      setEventsError('');

      const today = localToday();
      const { data, error: eventsQueryError } = await supabase
        .from('events')
        .select('*')
        .eq('is_published', true)
        .gte('event_date', today)
        .order('event_date', { ascending: true });

      if (cancelled) return;

      if (eventsQueryError) {
        setEvents([]);
        setEventsError(friendlyError(eventsQueryError));
        setEventsLoading(false);
        return;
      }

      const rows = data || [];
      const todayRows = rows.filter((ev) => ev.event_date === today);
      const list = todayRows.length > 0 ? todayRows : rows;

      setEventsMode(todayRows.length > 0 ? 'today' : 'upcoming');
      setEvents(list);
      setCarouselIndex(0);
      setEventsLoading(false);

      if (list.length === 0) return;

      const ids = list.map((ev) => ev.id);
      const { data: interestRows, error: interestError } = await supabase
        .rpc('get_event_interest_summary', { p_event_ids: ids });

      if (cancelled || interestError) return;

      const counts = {};
      const mine = {};
      (interestRows || []).forEach((row) => {
        counts[row.event_id] = Number(row.interest_count) || 0;
        if (row.interested) mine[row.event_id] = true;
      });

      setInterestCounts(counts);
      setMyInterests(mine);
    };

    loadEvents();

    return () => { cancelled = true; };
  }, [user?.id]);

  const scrollToCard = useCallback((index) => {
    const el = carouselRef.current;
    if (!el) return;
    const card = el.children[index];
    if (!card) return;
    const offset = card.getBoundingClientRect().left - el.getBoundingClientRect().left;
    el.scrollTo({ left: el.scrollLeft + offset - 20, behavior: 'smooth' });
  }, []);

  // Gentle auto-advance, disabled for reduced motion or while the member is swiping.
  useEffect(() => {
    if (events.length < 2 || autoPause || selectedEvent) return undefined;

    const reduceMotion = typeof window !== 'undefined'
      && window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) return undefined;

    const timer = setInterval(() => {
      if (document.hidden) return;
      const next = (carouselIndex + 1) % events.length;
      scrollToCard(next);
    }, 6000);

    return () => clearInterval(timer);
  }, [events.length, carouselIndex, autoPause, selectedEvent, scrollToCard]);

  const handleCarouselScroll = () => {
    const el = carouselRef.current;
    if (!el) return;
    const card = el.querySelector('[data-event-card]');
    if (!card) return;
    const step = card.offsetWidth + 12;
    const nextIndex = Math.max(0, Math.min(events.length - 1, Math.round(el.scrollLeft / step)));
    if (nextIndex !== carouselIndex) setCarouselIndex(nextIndex);
  };

  const toggleInterest = async (event) => {
    if (!user?.id || interestBusy) return;
    const isInterested = Boolean(myInterests[event.id]);
    setInterestBusy(true);
    setEventsError('');

    if (isInterested) {
      const { error: removeError } = await supabase
        .from('event_interests')
        .delete()
        .eq('event_id', event.id)
        .eq('user_id', user.id);

      if (removeError) {
        setEventsError(friendlyError(removeError));
      } else {
        setMyInterests((prev) => ({ ...prev, [event.id]: false }));
        setInterestCounts((prev) => ({
          ...prev,
          [event.id]: Math.max(0, (prev[event.id] || 1) - 1),
        }));
      }
    } else {
      const { error: insertError } = await supabase
        .from('event_interests')
        .insert({ event_id: event.id, user_id: user.id });

      if (!insertError) {
        setMyInterests((prev) => ({ ...prev, [event.id]: true }));
        setInterestCounts((prev) => ({ ...prev, [event.id]: (prev[event.id] || 0) + 1 }));
      } else if (insertError.code === '23505') {
        // Already registered (e.g. duplicate tap) — reflect the real state.
        setMyInterests((prev) => ({ ...prev, [event.id]: true }));
      } else {
        setEventsError(friendlyError(insertError));
      }
    }

    setInterestBusy(false);
  };

  const point = sermon?.points?.[activeIndex];
  const taughtDate = sermon?.taught_on
    ? new Date(sermon.taught_on).toLocaleDateString('en-NG', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
      })
    : '';

  const greetingComplete = typedGreeting.length >= Array.from(greetingBase).length;

  return (
    <div className="anim-fade-up min-h-screen" style={{ background: 'var(--bg)' }}>
      {/* Top bar */}
      <div className="flex justify-end items-center gap-3 px-5 pt-6 pb-2 safe-top">
        <button
          onClick={() => navigate('/announcements')}
          className="w-11 h-11 rounded-full flex items-center justify-center active:scale-95 transition relative"
          style={{ background: 'var(--card)', border: '1px solid var(--border)' }}
        >
          <Bell size={20} style={{ color: 'var(--text)' }} />
          <span
            className="absolute top-2.5 right-2.5 w-2 h-2 rounded-full"
            style={{ background: 'var(--accent)' }}
          />
        </button>

        <button
          onClick={() => navigate('/profile')}
          className="w-11 h-11 rounded-full flex items-center justify-center active:scale-95 transition"
          style={{ background: 'var(--card)', border: '2px solid var(--success)' }}
        >
          <div
            className="w-7 h-7 rounded-full flex items-center justify-center"
            style={{ background: 'var(--card-soft)' }}
          >
            <span className="text-xs font-semibold" style={{ color: 'var(--text)' }}>
              {initial}
            </span>
          </div>
        </button>
      </div>

      <div className="px-5 pt-2">
        <PushPrompt />
      </div>

      {/* Greeting */}
      <div className="px-5 pt-3">
        <p className="text-base" style={{ color: 'var(--text-muted)' }}>
          {typedGreeting}
          {!greetingComplete && <span className="typing-caret">|</span>}
        </p>
        <h1 className="font-display text-4xl mt-1" style={{ color: 'var(--text)' }}>
          {firstName}
        </h1>
      </div>

      {/* Sermon point card */}
      <div className="px-5 mt-6">
        {loading && (
          <div
            className="w-full rounded-3xl p-5 flex items-center justify-center"
            style={{ background: 'var(--card)', border: '1px solid var(--border)', minHeight: '200px' }}
          >
            <div
              className="w-10 h-10 rounded-full border-2 animate-spin"
              style={{ borderColor: 'var(--border)', borderTopColor: 'var(--primary)' }}
            />
          </div>
        )}

        {!loading && !sermon && (
          <div
            className="w-full rounded-3xl p-6 text-center"
            style={{ background: 'var(--card)', border: '1px solid var(--border)' }}
          >
            <BookOpen size={28} className="mx-auto" style={{ color: 'var(--text-muted)' }} />
            <p className="text-sm mt-3" style={{ color: 'var(--text)' }}>
              No sermon yet this week
            </p>
            <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
              Your teacher hasn't uploaded this week's lesson. Check back soon.
            </p>
          </div>
        )}

        {!loading && sermon && point && (
          <button
            onClick={() => navigate('/sermons')}
            className="relative w-full rounded-3xl p-5 overflow-hidden text-left active:scale-[0.99] transition"
            style={{
              background: 'linear-gradient(135deg, var(--primary) 0%, #1d4ed8 100%)',
              boxShadow: '0 8px 32px rgba(37, 99, 235, 0.35)',
              minHeight: '200px'
            }}
          >
            <div className="transition-opacity duration-300" style={{ opacity: fade ? 1 : 0 }}>
              <div className="flex items-center justify-between mb-3">
                <p className="text-white/80 text-[11px] font-semibold uppercase tracking-wide">
                  {sermon.title}
                </p>
                <span
                  className="text-[10px] font-semibold uppercase tracking-wide px-2 py-0.5 rounded"
                  style={{ background: 'rgba(255,255,255,0.2)', color: '#ffffff' }}
                >
                  {point.session}
                </span>
              </div>

              <div className="flex items-start justify-between gap-4">
                <p className="text-white text-base font-medium leading-snug flex-1 pr-2">
                  {point.body}
                </p>

                <div className="relative shrink-0">
                  <div
                    className="w-14 h-14 rounded-full flex items-center justify-center"
                    style={{
                      background: 'rgba(255,255,255,0.15)',
                      backdropFilter: 'blur(10px)',
                      boxShadow: '0 0 24px rgba(255,255,255,0.35)'
                    }}
                  >
                    <Zap size={24} className="text-white" fill="white" />
                  </div>
                </div>
              </div>

              <p className="text-white/90 text-xs font-medium mt-3">
                {point.scripture}
              </p>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-4 text-white/75 text-[11px]">
                <div className="flex items-center gap-1.5">
                  <User size={12} />
                  <span>{sermon.teacher}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Calendar size={12} />
                  <span>{taughtDate}</span>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-center gap-1.5 mt-4">
              {sermon.points.map((_, idx) => (
                <span
                  key={idx}
                  className="rounded-full transition-all"
                  style={{
                    width: idx === activeIndex ? '20px' : '6px',
                    height: '6px',
                    background: idx === activeIndex ? '#ffffff' : 'rgba(255,255,255,0.4)'
                  }}
                />
              ))}
            </div>
          </button>
        )}

        {error && (
          <p className="text-xs mt-3 text-center" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
        )}
      </div>

      {/* Quick Actions */}
      <div className="px-5 mt-8">
        <h2 className="text-lg font-semibold mb-3" style={{ color: 'var(--text)' }}>
          Quick Actions
        </h2>

        <div className="grid grid-cols-3 gap-3">
          {quickActions.map((action, idx) => (
            <button
              key={idx}
              onClick={() => navigate(action.to)}
              className="relative rounded-2xl p-4 flex flex-col items-center text-center active:scale-95 transition-colors"
              style={{
                background: 'var(--card)',
                border: '1px solid var(--border)',
                boxShadow: '0 1px 2px rgba(10, 14, 31, 0.04)',
              }}
            >
              <span
                aria-hidden="true"
                className="absolute rounded-full"
                style={{
                  top: '8px',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  width: '18px',
                  height: '2px',
                  background: 'var(--primary)',
                  opacity: 0.75,
                }}
              />
              <div
                className="w-11 h-11 rounded-full flex items-center justify-center mb-2"
                style={{ background: `${action.color}15` }}
              >
                <action.icon size={20} style={{ color: action.color }} />
              </div>
              <p className="text-xs font-semibold" style={{ color: 'var(--text)' }}>
                {action.title}
              </p>
              <p className="text-[10px] mt-1 leading-tight" style={{ color: 'var(--text-dim)' }}>
                {action.sub}
              </p>
            </button>
          ))}
        </div>
      </div>

      {/* Today's Activities */}
      <div className="px-5 mt-8">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold" style={{ color: 'var(--text)' }}>
            Today's Activities
          </h2>
          {eventsMode === 'upcoming' && events.length > 0 && (
            <span
              className="text-[10px] font-semibold uppercase tracking-wide px-2 py-1 rounded-full"
              style={{ background: 'var(--primary-soft)', color: 'var(--primary)' }}
            >
              Coming up
            </span>
          )}
        </div>

        {eventsLoading && (
          <div
            className="rounded-3xl flex items-center justify-center"
            style={{ background: 'var(--card)', border: '1px solid var(--border)', minHeight: '180px' }}
          >
            <div
              className="w-9 h-9 rounded-full border-2 animate-spin"
              style={{ borderColor: 'var(--border)', borderTopColor: 'var(--primary)' }}
            />
          </div>
        )}

        {!eventsLoading && events.length === 0 && (
          <div className="flex flex-col items-center justify-center py-8">
            <div
              className="w-12 h-12 rounded-xl flex items-center justify-center"
              style={{ background: 'var(--card)', border: '1px solid var(--border)' }}
            >
              <CalendarDays size={22} style={{ color: 'var(--text-muted)' }} />
            </div>
            <p className="text-sm mt-4" style={{ color: 'var(--text-muted)' }}>
              No activities scheduled for today
            </p>
            <p className="text-xs mt-1" style={{ color: 'var(--text-dim)' }}>
              New church events will appear here.
            </p>
          </div>
        )}

        {!eventsLoading && events.length > 0 && (
          <>
            <div
              ref={carouselRef}
              onScroll={handleCarouselScroll}
              onPointerDown={() => setAutoPause(true)}
              onPointerUp={() => setAutoPause(false)}
              onPointerCancel={() => setAutoPause(false)}
              onTouchEnd={() => setAutoPause(false)}
              className="-mx-5 px-5 flex gap-3 overflow-x-auto snap-x snap-mandatory no-scrollbar pb-1"
            >
              {events.map((event, index) => (
                <button
                  key={event.id}
                  data-event-card
                  onClick={() => setSelectedEvent(event)}
                  className="snap-start shrink-0 w-[86%] md:w-[58%] lg:w-[46%] rounded-3xl overflow-hidden relative text-left active:scale-[0.99] transition"
                  style={{ background: 'var(--card)', border: '1px solid var(--border)' }}
                >
                  <div className="relative aspect-[4/5]">
                    {(event.flyer_path || event.flyer_url) ? (
                      <EventFlyerImage
                        flyerPath={event.flyer_path}
                        flyerUrl={event.flyer_url}
                        alt=""
                        loading={index === 0 ? 'eager' : 'lazy'}
                        className="absolute inset-0 w-full h-full object-cover"
                        fallback={(
                          <div
                            className="absolute inset-0 flex items-center justify-center"
                            style={{ background: 'linear-gradient(135deg, var(--primary) 0%, #1d4ed8 100%)' }}
                          >
                            <CalendarDays size={46} className="text-white/70" />
                          </div>
                        )}
                      />
                    ) : (
                      <div
                        className="absolute inset-0 flex items-center justify-center"
                        style={{ background: 'linear-gradient(135deg, var(--primary) 0%, #1d4ed8 100%)' }}
                      >
                        <CalendarDays size={46} className="text-white/70" />
                      </div>
                    )}

                    <div
                      className="absolute inset-0"
                      style={{
                        background: 'linear-gradient(to top, rgba(3,7,18,0.9) 0%, rgba(3,7,18,0.45) 42%, rgba(3,7,18,0.05) 72%)'
                      }}
                    />

                    <div className="absolute top-3 left-3 flex items-center gap-2">
                      <span
                        className="text-[10px] font-semibold uppercase tracking-wide px-2 py-1 rounded-full"
                        style={{ background: 'rgba(255,255,255,0.2)', color: '#ffffff', backdropFilter: 'blur(6px)' }}
                      >
                        {event.category || 'Event'}
                      </span>
                      <span
                        className="text-[10px] font-semibold uppercase tracking-wide px-2 py-1 rounded-full"
                        style={{ background: 'rgba(255,255,255,0.2)', color: '#ffffff', backdropFilter: 'blur(6px)' }}
                      >
                        {eventsMode === 'today' ? 'Today' : formatEventDate(event.event_date)}
                      </span>
                    </div>

                    <div className="absolute inset-x-0 bottom-0 p-4">
                      <h3 className="text-white font-display text-xl leading-tight">
                        {event.title}
                      </h3>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-[11px] text-white/85">
                        {event.start_time && (
                          <span className="flex items-center gap-1">
                            <Clock size={12} />
                            {event.start_time}{event.end_time ? ` – ${event.end_time}` : ''}
                          </span>
                        )}
                        {event.location && (
                          <span className="flex items-center gap-1">
                            <MapPin size={12} />
                            {event.location}
                          </span>
                        )}
                      </div>

                      {event.description && (
                        <p className="text-[11px] text-white/80 mt-2 line-clamp-2">
                          {event.description}
                        </p>
                      )}

                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-white/90 mt-2">
                        View details
                        <ChevronRight size={13} />
                      </span>
                    </div>
                  </div>
                </button>
              ))}
            </div>

            {events.length > 1 && (
              <div className="flex items-center justify-center gap-1.5 mt-3">
                {events.map((event, idx) => (
                  <button
                    key={event.id}
                    aria-label={`Show event ${idx + 1}`}
                    onClick={() => scrollToCard(idx)}
                    className="rounded-full transition-all"
                    style={{
                      width: idx === carouselIndex ? '18px' : '6px',
                      height: '6px',
                      background: idx === carouselIndex ? 'var(--primary)' : 'var(--border)',
                    }}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {!eventsLoading && eventsError && (
          <p className="text-xs mt-3 text-center" style={{ color: 'var(--danger)' }}>
            {eventsError}
          </p>
        )}
      </div>

      {/* Growth shortcut */}
      <div className="px-5 mt-4 mb-6">
        <button
          onClick={() => navigate('/growth')}
          className="w-full rounded-2xl p-4 flex items-center gap-3 active:scale-[0.98] transition"
          style={{ background: 'var(--card)', border: '1px solid var(--border)' }}
        >
          <div
            className="w-10 h-10 rounded-full flex items-center justify-center"
            style={{ background: 'var(--primary-soft)' }}
          >
            <Compass size={20} style={{ color: 'var(--primary)' }} />
          </div>
          <div className="text-left flex-1">
            <p className="text-sm font-medium" style={{ color: 'var(--text)' }}>
              Explore Growth
            </p>
            <p className="text-xs" style={{ color: 'var(--text-dim)' }}>
              Track your spiritual journey
            </p>
          </div>
          <Flame size={18} style={{ color: 'var(--accent)' }} />
        </button>
      </div>

      {/* Event details sheet */}
      <BottomSheet
        open={Boolean(selectedEvent)}
        onClose={() => setSelectedEvent(null)}
        title="Event Details"
        footerClassName="sheet-footer--bordered"
        footer={selectedEvent ? (
          <>
            <button
              onClick={() => toggleInterest(selectedEvent)}
              disabled={interestBusy || !user}
              className="w-full py-4 rounded-2xl font-medium flex items-center justify-center gap-2 active:scale-[0.98] transition disabled:opacity-60"
              style={{
                background: myInterests[selectedEvent.id] ? 'var(--success-soft)' : 'var(--primary)',
                color: myInterests[selectedEvent.id] ? 'var(--success)' : '#ffffff',
                border: myInterests[selectedEvent.id] ? '1px solid var(--success)' : '1px solid transparent',
              }}
            >
              <Heart
                size={18}
                fill={myInterests[selectedEvent.id] ? 'currentColor' : 'none'}
              />
              {myInterests[selectedEvent.id] ? "I'm Interested ✓" : "I'm Interested"}
            </button>

            {myInterests[selectedEvent.id] && (
              <p className="text-[11px] text-center mt-2" style={{ color: 'var(--text-muted)' }}>
                Tap again to withdraw your interest.
              </p>
            )}
          </>
        ) : null}
      >
        {selectedEvent && (
          <>
            {(selectedEvent.flyer_path || selectedEvent.flyer_url) ? (
              <div
                className="rounded-2xl overflow-hidden flex items-center justify-center"
                style={{ background: 'var(--card-soft)', border: '1px solid var(--border)' }}
              >
                <EventFlyerImage
                  flyerPath={selectedEvent.flyer_path}
                  flyerUrl={selectedEvent.flyer_url}
                  alt={`${selectedEvent.title} flyer`}
                  loading="eager"
                  className="w-full max-h-[42vh] object-contain"
                  fallback={(
                    <div
                      className="w-full flex items-center justify-center"
                      style={{
                        background: 'linear-gradient(135deg, var(--primary) 0%, #1d4ed8 100%)',
                        height: '150px',
                      }}
                    >
                      <CalendarDays size={44} className="text-white/75" />
                    </div>
                  )}
                />
              </div>
            ) : (
              <div
                className="rounded-2xl flex items-center justify-center"
                style={{
                  background: 'linear-gradient(135deg, var(--primary) 0%, #1d4ed8 100%)',
                  height: '150px',
                }}
              >
                <CalendarDays size={44} className="text-white/75" />
              </div>
            )}

            <div className="flex items-center gap-2 mt-4">
              <span
                className="text-[10px] font-semibold uppercase tracking-wide px-2 py-1 rounded-full"
                style={{ background: 'var(--primary-soft)', color: 'var(--primary)' }}
              >
                {selectedEvent.category || 'Event'}
              </span>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {formatEventDate(selectedEvent.event_date)}
              </span>
            </div>

            <h2 className="font-display text-2xl mt-2" style={{ color: 'var(--text)' }}>
              {selectedEvent.title}
            </h2>

            <div className="space-y-2 mt-4">
              <DetailRow icon={Calendar} text={formatEventDate(selectedEvent.event_date)} />
              {(selectedEvent.start_time || selectedEvent.end_time) && (
                <DetailRow
                  icon={Clock}
                  text={[selectedEvent.start_time, selectedEvent.end_time].filter(Boolean).join(' – ')}
                />
              )}
              {selectedEvent.location && (
                <DetailRow icon={MapPin} text={selectedEvent.location} />
              )}
            </div>

            {selectedEvent.description && (
              <div className="mt-4">
                <p className="text-xs uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                  About this event
                </p>
                <p
                  className="text-sm mt-2 leading-relaxed whitespace-pre-line"
                  style={{ color: 'var(--text)' }}
                >
                  {selectedEvent.description}
                </p>
              </div>
            )}

            <div className="flex items-center gap-2 mt-5" style={{ color: 'var(--text-muted)' }}>
              <Heart size={16} style={{ color: 'var(--primary)' }} />
              <span className="text-sm">
                {interestCounts[selectedEvent.id] || 0}{' '}
                {(interestCounts[selectedEvent.id] || 0) === 1 ? 'member is' : 'members are'} interested
              </span>
            </div>

            <p className="text-[11px] mt-1" style={{ color: 'var(--text-dim)' }}>
              This is an expression of interest, not a confirmed attendance booking.
            </p>
          </>
        )}
      </BottomSheet>
    </div>
  );
}

function DetailRow({ icon: Icon, text }) {
  return (
    <div className="flex items-center gap-2 text-sm" style={{ color: 'var(--text)' }}>
      <Icon size={15} style={{ color: 'var(--text-muted)' }} />
      <span>{text}</span>
    </div>
  );
}
