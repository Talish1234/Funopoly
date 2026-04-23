const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const STARTING_BALANCE = 25000;
const BANK_ID = 'BANK';

const rooms = {};

function getRoom(roomId) {
  if (!rooms[roomId]) {
    rooms[roomId] = {
      players: {
        [BANK_ID]: {
          id: BANK_ID,
          name: 'The Bank',
          balance: Infinity,
          color: '#e8b84b',
          socketId: null,
          isBank: true,
          joinedAt: Date.now()
        }
      },
      transactions: []
    };
  }
  return rooms[roomId];
}

function broadcastRoom(roomId) {
  const room = getRoom(roomId);
  const safeRoom = {
    ...room,
    players: Object.fromEntries(
      Object.entries(room.players).map(([id, p]) => [
        id,
        { ...p, balance: p.isBank ? null : p.balance }
      ])
    )
  };
  io.to(roomId).emit('room_update', safeRoom);
}

const PLAYER_COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#9b59b6',
  '#e67e22', '#1abc9c', '#e91e63', '#00bcd4'
];

let colorIndex = 0;

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  socket.on('join_room', ({ roomId, playerName }) => {
    if (!roomId || !playerName) return;

    const room = getRoom(roomId);

    // ── BANK JOIN ─────────────────────────────
    if (playerName.trim().toLowerCase() === 'bank') {
      const bank = room.players[BANK_ID];

      if (bank.socketId && bank.socketId !== socket.id) {
        socket.emit('error', { message: 'The Bank is already controlled!' });
        return;
      }

      bank.socketId = socket.id;

      socket.join(roomId);
      socket.data = { roomId, playerId: BANK_ID };

      socket.emit('joined', { playerId: BANK_ID, roomId });
      broadcastRoom(roomId);

      console.log(`Bank connected in room ${roomId}`);
      return;
    }

    // ── RECONNECT EXISTING PLAYER ─────────────
    const existingPlayer = Object.values(room.players).find(
      p => p.name.toLowerCase() === playerName.toLowerCase() && !p.isBank
    );

    if (existingPlayer) {
      existingPlayer.socketId = socket.id;

      socket.join(roomId);
      socket.data = { roomId, playerId: existingPlayer.id };

      socket.emit('joined', {
        playerId: existingPlayer.id,
        roomId
      });

      broadcastRoom(roomId);

      console.log(`${playerName} rejoined room ${roomId}`);
      return;
    }

    // ── NEW PLAYER ────────────────────────────
    const playerId = `P_${socket.id.slice(0, 8)}`;

    room.players[playerId] = {
      id: playerId,
      name: playerName,
      balance: STARTING_BALANCE,
      color: PLAYER_COLORS[colorIndex % PLAYER_COLORS.length],
      socketId: socket.id,
      isBank: false,
      joinedAt: Date.now()
    };

    colorIndex++;

    socket.join(roomId);
    socket.data = { roomId, playerId };

    const tx = {
      id: Date.now(),
      type: 'join',
      from: BANK_ID,
      to: playerId,
      amount: STARTING_BALANCE,
      note: `${playerName} joined the game`,
      timestamp: Date.now()
    };

    room.transactions.unshift(tx);

    socket.emit('joined', { playerId, roomId });
    broadcastRoom(roomId);

    console.log(`${playerName} joined room ${roomId}`);
  });

  socket.on('transfer', ({ fromId, toId, amount, note }) => {
    const { roomId, playerId } = socket.data || {};
    if (!roomId || fromId !== playerId) return;

    const room = getRoom(roomId);
    const sender = room.players[fromId];
    const receiver = room.players[toId];

    if (!sender || !receiver) {
      socket.emit('error', { message: 'Player not found' });
      return;
    }

    const amt = parseInt(amount);
    if (isNaN(amt) || amt <= 0) {
      socket.emit('error', { message: 'Invalid amount' });
      return;
    }

    if (!sender.isBank && sender.balance < amt) {
      socket.emit('error', { message: 'Insufficient funds!' });
      return;
    }

    if (!sender.isBank) sender.balance -= amt;
    if (!receiver.isBank) receiver.balance += amt;

    const tx = {
      id: Date.now(),
      type: 'transfer',
      from: fromId,
      to: toId,
      amount: amt,
      note: note || '',
      timestamp: Date.now()
    };

    room.transactions.unshift(tx);
    if (room.transactions.length > 100) room.transactions.pop();

    broadcastRoom(roomId);

    io.to(roomId).emit('transaction_made', {
      tx,
      fromName: sender.name,
      toName: receiver.name
    });
  });

  socket.on('collect_from_bank', ({ playerId, amount, reason }) => {
    const { roomId } = socket.data || {};
    if (!roomId) return;

    const room = getRoom(roomId);
    const player = room.players[playerId];
    if (!player) return;

    const amt = parseInt(amount);
    if (isNaN(amt) || amt <= 0) return;

    player.balance += amt;

    const tx = {
      id: Date.now(),
      type: 'bank_collect',
      from: BANK_ID,
      to: playerId,
      amount: amt,
      note: reason || 'Collected from Bank',
      timestamp: Date.now()
    };

    room.transactions.unshift(tx);

    broadcastRoom(roomId);

    io.to(roomId).emit('transaction_made', {
      tx,
      fromName: 'The Bank',
      toName: player.name
    });
  });

  socket.on('pay_bank', ({ playerId, amount, reason }) => {
    const { roomId } = socket.data || {};
    if (!roomId) return;

    const room = getRoom(roomId);
    const player = room.players[playerId];
    if (!player) return;

    const amt = parseInt(amount);
    if (isNaN(amt) || amt <= 0) return;

    if (player.balance < amt) {
      socket.emit('error', { message: 'Insufficient funds!' });
      return;
    }

    player.balance -= amt;

    const tx = {
      id: Date.now(),
      type: 'bank_pay',
      from: playerId,
      to: BANK_ID,
      amount: amt,
      note: reason || 'Paid to Bank',
      timestamp: Date.now()
    };

    room.transactions.unshift(tx);

    broadcastRoom(roomId);

    io.to(roomId).emit('transaction_made', {
      tx,
      fromName: player.name,
      toName: 'The Bank'
    });
  });

  socket.on('disconnect', () => {
    const { roomId, playerId } = socket.data || {};
    if (roomId && playerId) {
      const room = rooms[roomId];
      if (room && room.players[playerId]) {
        room.players[playerId].socketId = null;
        broadcastRoom(roomId);
      }
    }
    console.log('Client disconnected:', socket.id);
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Monopoly Bank server running on port ${PORT}`);
});