// Private notes: one JSON file per user in data/notes/. Only the owner can ever reach them.
import crypto from 'node:crypto';
import express from 'express';
import { HttpError, str, now } from '../security.js';
import { MAX_NOTES, MAX_NOTE_TITLE, MAX_NOTE_BODY, UUID_RE } from '../config.js';
import { readNotes, writeNotes, withLock } from '../files.js';

const router = express.Router();
router.use(express.json({ limit: '128kb' }));

function cleanNote(b) {
  const body = b && typeof b === 'object' ? b : {};
  const title = str(body.title).trim();
  const text = str(body.body);
  if (title.length > MAX_NOTE_TITLE) throw new HttpError(400, `Title is too long (max ${MAX_NOTE_TITLE})`);
  if (text.length > MAX_NOTE_BODY) throw new HttpError(400, `Note is too long (max ${MAX_NOTE_BODY} characters)`);
  return { title, body: text };
}
function noteId(id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'Note not found');
  return id;
}

router.get('/', async (req, res) => {
  const notes = await readNotes(req.user.id);
  res.json({ notes: notes.sort((a, b) => b.updatedAt - a.updatedAt) });
});

router.post('/', async (req, res) => {
  const data = cleanNote(req.body);
  const note = await withLock(`notes:${req.user.id}`, async () => {
    const notes = await readNotes(req.user.id);
    if (notes.length >= MAX_NOTES) throw new HttpError(400, `You can have at most ${MAX_NOTES} notes`);
    const t = now();
    const created = { id: crypto.randomUUID(), ...data, createdAt: t, updatedAt: t };
    await writeNotes(req.user.id, [...notes, created]);
    return created;
  });
  res.json({ note });
});

router.put('/:id', async (req, res) => {
  const id = noteId(req.params.id);
  const data = cleanNote(req.body);
  const note = await withLock(`notes:${req.user.id}`, async () => {
    const notes = await readNotes(req.user.id);
    const i = notes.findIndex((n) => n.id === id);
    if (i < 0) throw new HttpError(404, 'Note not found');
    notes[i] = { ...notes[i], ...data, updatedAt: now() };
    await writeNotes(req.user.id, notes);
    return notes[i];
  });
  res.json({ note });
});

router.delete('/:id', async (req, res) => {
  const id = noteId(req.params.id);
  await withLock(`notes:${req.user.id}`, async () => {
    const notes = await readNotes(req.user.id);
    await writeNotes(req.user.id, notes.filter((n) => n.id !== id));
  });
  res.json({ ok: true });
});

export default router;
