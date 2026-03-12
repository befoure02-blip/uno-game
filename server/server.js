require('dotenv').config();
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());

// === ПОДКЛЮЧЕНИЕ К SUPABASE ===
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_KEY
);

console.log('✅ Supabase подключен');

// Хранилище сессий
const activeUsers = new Map();
const userSockets = new Map();

// ================== AUTH API ==================
app.post('/api/register', async (req, res) => {
    try {
        const { username, tag, password } = req.body;
        const hashedPassword = await bcrypt.hash(password, 10);
        
        const { data, error } = await supabase
            .from('users')
            .insert([{ 
                username, 
                tag, 
                password: hashedPassword,
                wins: 0,
                losses: 0
            }])
            .select();
        
        if (error) throw error;
        
        res.json({ success: true, userId: data[0].id });
    } catch (err) {
        res.status(400).json({ success: false, error: 'Пользователь уже существует' });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        
        const { data: users, error } = await supabase
            .from('users')
            .select('*')
            .eq('username', username)
            .single();
        
        if (error || !users) {
            return res.status(401).json({ success: false, error: 'Неверные данные' });
        }
        
        const user = users;
        if (!(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({ success: false, error: 'Неверные данные' });
        }
        
        const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET);
        res.json({ 
            success: true, 
            token, 
            user: { 
                id: user.id, 
                username: user.username, 
                tag: user.tag, 
                wins: user.wins 
            } 
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/user/:id', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('users')
            .select('id, username, tag, avatar, wins, losses, createdAt')
            .eq('id', req.params.id)
            .single();
        
        if (error || !data) return res.status(404).json({ error: 'Пользователь не найден' });
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/top50', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('users')
            .select('username, tag, wins')
            .order('wins', { ascending: false })
            .limit(50);
        
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/send-message', async (req, res) => {
    try {
        const { senderId, receiverId, content } = req.body;
        
        const { error } = await supabase
            .from('messages')
            .insert([{ senderId, receiverId, content }]);
        
        if (error) throw error;
        
        const socketId = userSockets.get(receiverId);
        if (socketId) io.to(socketId).emit('new-message', { senderId, content });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/messages/:userId/:contactId', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('messages')
            .select('*')
            .or(`senderId.eq.${req.params.userId},receiverId.eq.${req.params.userId}`)
            .or(`senderId.eq.${req.params.contactId},receiverId.eq.${req.params.contactId}`)
            .order('timestamp', { ascending: true });
        
        if (error) throw error;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================== ROOM API ==================
const rooms = new Map();

app.post('/api/create-room', (req, res) => {
    try {
        const { hostId } = req.body;
        const roomId = 'ROOM' + Math.random().toString(36).substr(2, 6).toUpperCase();
        rooms.set(roomId, { roomId, host: hostId, players: [hostId], status: 'waiting' });
        res.json({ success: true, roomId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/join-room', (req, res) => {
    try {
        const { roomId, userId } = req.body;
        const room = rooms.get(roomId);
        if (!room || room.players.length >= 4) {
            return res.status(400).json({ error: 'Комната полная или не найдена' });
        }
        if (!room.players.includes(userId)) {
            room.players.push(userId);
        }
        res.json({ success: true, room });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================== SOCKET.IO ==================
io.on('connection', (socket) => {
    console.log('🔌 Подключен:', socket.id);

    socket.on('auth', (data) => {
        try {
            const decoded = jwt.verify(data.token, process.env.JWT_SECRET);
            activeUsers.set(socket.id, decoded.userId);
            userSockets.set(decoded.userId, socket.id);
            socket.emit('auth-success', { userId: decoded.userId });
        } catch {
            socket.emit('auth-error');
        }
    });

    socket.on('join-room', (data) => {
        socket.join(data.roomId);
        const room = rooms.get(data.roomId);
        if (room) {
            io.to(data.roomId).emit('room-update', { players: room.players, status: room.status });
        }
    });

    socket.on('start-game', (data) => {
        const room = rooms.get(data.roomId);
        if (room && room.players.length >= 2) {
            room.status = 'playing';
            room.gameState = initGame(room.players);
            io.to(data.roomId).emit('game-start', { gameState: room.gameState });
        }
    });

    socket.on('play-card', (data) => {
        const room = rooms.get(data.roomId);
        if (!room || room.status !== 'playing') return;

        const userId = activeUsers.get(socket.id);
        const playerIndex = room.players.findIndex(p => p.toString() === userId.toString());
        
        if (playerIndex !== room.gameState.currentPlayerIndex) return;

        const card = room.gameState.players[playerIndex].hand[data.cardIndex];
        
        if (isValidMove(card, 
            room.gameState.discardPile[room.gameState.discardPile.length - 1], 
            room.gameState.currentColor)) {
            
            room.gameState.players[playerIndex].hand.splice(data.cardIndex, 1);
            room.gameState.discardPile.push(card);

            if (card.color === 'black') {
                room.gameState.currentColor = data.chosenColor || 'red';
            } else {
                room.gameState.currentColor = card.color;
            }

            handleSpecialCard(room.gameState, card, playerIndex);

            if (room.gameState.players[playerIndex].hand.length === 0) {
                room.status = 'finished';
                supabase.from('users').update({ wins: supabase.raw('wins + 1') }).eq('id', userId);
                
                room.players.forEach((pid, idx) => {
                    if (idx !== playerIndex) {
                        supabase.from('users').update({ losses: supabase.raw('losses + 1') }).eq('id', pid);
                    }
                });
                
                io.to(data.roomId).emit('game-end', { winner: userId });
                return;
            }

            room.gameState.currentPlayerIndex = 
                (playerIndex + room.gameState.direction + room.gameState.players.length) % 
                room.gameState.players.length;
            
            io.to(data.roomId).emit('game-update', { gameState: room.gameState });
        }
    });

    socket.on('draw-card', (data) => {
        const room = rooms.get(data.roomId);
        if (!room || room.status !== 'playing') return;

        const userId = activeUsers.get(socket.id);
        const playerIndex = room.players.findIndex(p => p.toString() === userId.toString());
        
        if (playerIndex !== room.gameState.currentPlayerIndex) return;

        if (room.gameState.deck.length === 0) reshuffleDeck(room.gameState);
        
        const card = room.gameState.deck.pop();
        room.gameState.players[playerIndex].hand.push(card);
        
        room.gameState.currentPlayerIndex = 
            (playerIndex + room.gameState.direction + room.gameState.players.length) % 
            room.gameState.players.length;
        
        io.to(data.roomId).emit('game-update', { gameState: room.gameState });
    });

    socket.on('send-chat', async (data) => {
        const senderId = activeUsers.get(socket.id);
        await supabase.from('messages').insert([{ senderId, receiverId: data.receiverId, content: data.content }]);
        
        const receiverSocket = userSockets.get(data.receiverId);
        if (receiverSocket) {
            io.to(receiverSocket).emit('new-message', { senderId, content: data.content });
        }
    });

    socket.on('disconnect', () => {
        const userId = activeUsers.get(socket.id);
        if (userId) {
            userSockets.delete(userId);
            rooms.forEach((room, roomId) => {
                if (room.status === 'waiting') {
                    room.players = room.players.filter(p => p.toString() !== userId.toString());
                    if (room.players.length === 0) rooms.delete(roomId);
                }
            });
        }
        activeUsers.delete(socket.id);
        console.log('❌ Отключен:', socket.id);
    });
});

// ================== GAME LOGIC ==================
function initGame(players) {
    const colors = ['red', 'blue', 'green', 'yellow'];
    const values = ['0','1','2','3','4','5','6','7','8','9','+2','🚫','🔄'];
    let deck = [];
    
    colors.forEach(color => {
        values.forEach(val => {
            deck.push({ color, val, type: 'normal' });
            if (val !== '0') deck.push({ color, val, type: 'normal' });
        });
    });
    
    for (let i = 0; i < 4; i++) {
        deck.push({ color: 'black', val: '🌈', type: 'wild' });
        deck.push({ color: 'black', val: '+4', type: 'wild' });
    }
    
    deck.sort(() => Math.random() - 0.5);

    const gamePlayers = players.map(() => ({ hand: [] }));
    
    for (let i = 0; i < 7; i++) {
        gamePlayers.forEach(p => p.hand.push(deck.pop()));
    }

    let firstCard = deck.pop();
    while (firstCard.color === 'black') {
        deck.unshift(firstCard);
        firstCard = deck.pop();
    }

    return {
        deck,
        discardPile: [firstCard],
        currentColor: firstCard.color,
        currentPlayerIndex: 0,
        direction: 1,
        players: gamePlayers
    };
}

function isValidMove(card, topCard, currentColor) {
    if (card.color === 'black') return true;
    if (card.color === currentColor) return true;
    if (card.val === topCard.val) return true;
    return false;
}

function handleSpecialCard(gameState, card, playerIndex) {
    if (card.val === '+2' || card.val === '+4') {
        const count = card.val === '+2' ? 2 : 4;
        const nextPlayer = (playerIndex + gameState.direction + gameState.players.length) % gameState.players.length;
        for (let i = 0; i < count; i++) {
            if (gameState.deck.length === 0) reshuffleDeck(gameState);
            gameState.players[nextPlayer].hand.push(gameState.deck.pop());
        }
        gameState.currentPlayerIndex = playerIndex;
    } else if (card.val === '🚫') {
        gameState.currentPlayerIndex = playerIndex;
    } else if (card.val === '🔄') {
        gameState.direction *= -1;
    }
}

function reshuffleDeck(gameState) {
    const topCard = gameState.discardPile.pop();
    gameState.deck = gameState.discardPile.sort(() => Math.random() - 0.5);
    gameState.discardPile = [topCard];
}

// ================== ЗАПУСК ==================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Сервер запущен на порту ${PORT}`);
    console.log(`📡 Socket.IO готов к подключениям`);
    console.log(`☁️ Supabase подключен`);
});