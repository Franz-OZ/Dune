const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const mongoose = require('mongoose');

const FACTIONS = ['Harkonnen', 'Atreides', 'Bene-Gesserit', 'Emperor', 'Fremen', 'Spacing-Guild', 'Tleilaxu', 'Ixian'];
const DB_RETRY_MS = 30 * 1000;

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1); // hosts such as Heroku handle https in front of the app

// extended: false keeps form fields as plain text, so a request can't smuggle in database operators
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  name: 'dune.sid',
  // Sessions live in memory, so a new secret per start only means logging in again after a restart
  secret: crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 8 * 60 * 60 * 1000 }
}));

// ---- Database ----

const gameSchema = new mongoose.Schema({
  name: String,
  faction: String,
  soloWin: Number,
  allianceWin: Number
});

const playerSchema = new mongoose.Schema({
  name: String,
  score: Number,
  gamesPlayed: Number,
  soloWins: Number,
  allianceWins: Number,
  faction: Array,
  logoNum: Number,
  games: [gameSchema]
});

const Game = mongoose.model('Game', gameSchema);
const Player = mongoose.model('Player', playerSchema);

function connectToDatabase() {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set, so the scoreboard has no database. See .env.example');
    return;
  }
  mongoose.connect(process.env.MONGODB_URI).catch((err) => {
    console.error('Could not connect to the database, trying again in 30 seconds:', err.message);
    setTimeout(connectToDatabase, DB_RETRY_MS);
  });
}

mongoose.connection.on('error', (err) => console.error('Database error:', err.message));

// ---- Helpers ----

// Form fields can be missing, or repeated (which makes them an array)
const text = (value) => (typeof value === 'string' ? value.trim() : '');

const randomLogo = () => Math.floor(Math.random() * 30) + 1;

const showMessage = (res, status, title, message) =>
  res.status(status).render('message', { title, message });

const playerNotFound = (res) =>
  showMessage(res, 404, 'Player not found', 'That player does not exist, or has been deleted.');

// Sends errors from async routes to the error page instead of crashing the app
const route = (handler) => (req, res, next) => handler(req, res, next).catch(next);

const digest = (value) => crypto.createHash('sha256').update(value).digest();

// False when the expected value isn't configured, so a missing setting never lets anyone in
function matches(given, expected) {
  if (typeof given !== 'string' || !expected) return false;
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

function requireAdmin(req, res, next) {
  if (req.session.isAdmin) return next();
  res.redirect(303, '/login');
}

function requireDatabase(req, res, next) {
  if (mongoose.connection.readyState === 1) return next();
  showMessage(res, 503, 'Scoreboard unavailable', 'The scoreboard cannot reach its database right now. Please try again later.');
}

// ---- Public pages ----

app.get('/', requireDatabase, route(async (req, res) => {
  const foundPlayers = await Player.find().sort({ score: -1 });
  res.render('index', { foundPlayers, rank: 0 });
}));

app.get('/playerdash/:playerId', requireDatabase, route(async (req, res) => {
  const { playerId } = req.params;
  const clickedPlayer = mongoose.isObjectIdOrHexString(playerId) ? await Player.findById(playerId) : null;
  if (!clickedPlayer) return playerNotFound(res);
  res.render('playerdash', { clickedPlayer });
}));

// Open to everyone on purpose: the button is on the public player page
app.post('/changeProfile', requireDatabase, route(async (req, res) => {
  const player = await Player.findOne({ name: text(req.body.playah) });
  if (!player) return playerNotFound(res);
  player.logoNum = randomLogo();
  await player.save();
  res.redirect('/playerdash/' + player._id);
}));

app.get('/rules', (req, res) => res.render('rules'));

app.get('/about', (req, res) => res.render('about'));

// ---- Login ----

app.get('/login', (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin');
  res.render('login');
});

app.post('/login', (req, res, next) => {
  const nameOk = matches(req.body.username, process.env.UNAME);
  const passwordOk = matches(req.body.passs, process.env.PW);
  if (!nameOk || !passwordOk) return res.status(401).render('loginfailed');
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.isAdmin = true;
    res.redirect(303, '/admin');
  });
});

app.post('/logout', (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.clearCookie('dune.sid');
    res.redirect(303, '/');
  });
});

// ---- Admin only ----

app.get('/admin', requireAdmin, requireDatabase, route(async (req, res) => {
  const foundPlayers = await Player.find().sort({ score: -1 });
  res.render('admin', { foundPlayers, rank: 0 });
}));

app.post('/admin', requireAdmin, requireDatabase, route(async (req, res) => {
  const faction = text(req.body.faction);
  if (!FACTIONS.includes(faction)) {
    return showMessage(res, 400, 'Game not recorded', 'Please choose a faction from the list.');
  }
  const player = await Player.findOne({ name: text(req.body.players) });
  if (!player) return playerNotFound(res);

  const soloWin = req.body.soloW === '1' ? 1 : 0;
  const allianceWin = req.body.allW === '1' ? 1 : 0;
  const game = new Game({ name: player.name, faction, soloWin, allianceWin });
  await game.save();

  player.soloWins += soloWin;
  player.allianceWins += allianceWin;
  player.faction.push(faction);
  player.gamesPlayed = player.faction.length;
  player.score = player.soloWins * 2 + player.allianceWins;
  player.games.push(game);
  await player.save();
  res.redirect('/admin');
}));

app.post('/newplayer', requireAdmin, requireDatabase, route(async (req, res) => {
  const name = text(req.body.newPlayer);
  if (!name) return showMessage(res, 400, 'Player not added', 'Please enter a player name.');
  await Player.create({ name, score: 0, soloWins: 0, allianceWins: 0, gamesPlayed: 0, logoNum: randomLogo() });
  res.redirect('/admin');
}));

app.post('/deleteplayer', requireAdmin, requireDatabase, route(async (req, res) => {
  const result = await Player.deleteOne({ name: text(req.body.playerstodel) });
  if (!result.deletedCount) return playerNotFound(res);
  res.redirect('/admin');
}));

// ---- Errors ----

app.use((req, res) => showMessage(res, 404, 'Page not found', 'There is nothing at this address.'));

app.use((err, req, res, next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error(err);
  if (res.headersSent) return next(err);
  showMessage(res, status, 'Something went wrong', 'That did not work. Please go back and try again.');
});

connectToDatabase();

app.listen(process.env.PORT || 3000, () => {
  console.log('Server is up and running');
});
