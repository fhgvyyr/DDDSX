import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import dotenv from 'dotenv';
import { dbService } from './src/db/dbService';
import { BotEngine, initRealTelegrafBot } from './src/bot/botEngine';
import { botTranslations } from './src/bot/translations';

// Load environment variables
dotenv.config();

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Middleware
  app.use(express.json());

  // --- API ENDPOINTS ---

  // 1. Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // 2. Chat Simulation endpoint (for browser-based chat play)
  app.post('/api/bot/simulate', async (req, res) => {
    try {
      const { userId, username, text, firstName, lastName } = req.body;
      if (!userId) {
        return res.status(400).json({ error: 'Missing userId parameter' });
      }

      const responses = await BotEngine.handleInteraction(
        userId, 
        username || `User_${userId.slice(-4)}`, 
        text || '', 
        { firstName, lastName }
      );

      res.json({ responses });
    } catch (err: any) {
      console.error('Simulation error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 2b. Mini App: Get User details
  app.get('/api/bot/users/:telegramId', async (req, res) => {
    try {
      const { telegramId } = req.params;
      const user = await dbService.getUser(telegramId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      res.json({ user });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 2c. Mini App: Direct Mining Claim
  app.post('/api/bot/mine', async (req, res) => {
    try {
      const { telegramId } = req.body;
      const user = await dbService.getUser(telegramId);
      if (!user) return res.status(404).json({ error: 'User not found' });
      if (user.isBanned) return res.status(403).json({ error: 'Banned' });

      const settings = await dbService.getSettings();
      const now = Date.now();
      const hasClaimedBefore = !!user.lastMiningClaim;
      const nextClaimTime = hasClaimedBefore ? new Date(user.lastMiningClaim!).getTime() + 24 * 60 * 60 * 1000 : 0;
      
      if (now < nextClaimTime) {
        return res.status(400).json({ error: 'Mining in progress' });
      }

      const reward = settings.miningReward;
      const nextClaim = new Date(now + 24 * 60 * 60 * 1000).toISOString();

      await dbService.addMiningSession({
        userId: telegramId,
        amount: reward,
        claimedAt: new Date(now).toISOString(),
        nextAvailableAt: nextClaim
      });

      const updated = await dbService.updateUser(telegramId, {
        balance: user.balance + reward,
        totalMiningRewards: user.totalMiningRewards + reward,
        lastMiningClaim: new Date(now).toISOString()
      });

      await dbService.addAdminLog('system', 'MINING_CLAIM_WEBAPP', `WebApp: User ${user.username} claimed mining reward of ${reward} BDT.`);

      res.json({ user: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 2d. Mini App: Direct Daily Bonus Claim
  app.post('/api/bot/daily-bonus', async (req, res) => {
    try {
      const { telegramId } = req.body;
      const user = await dbService.getUser(telegramId);
      if (!user) return res.status(404).json({ error: 'User not found' });
      if (user.isBanned) return res.status(403).json({ error: 'Banned' });

      const settings = await dbService.getSettings();
      const now = Date.now();
      const hasBonusClaimed = !!user.lastDailyBonusClaim;
      const nextBonusTime = hasBonusClaimed ? new Date(user.lastDailyBonusClaim!).getTime() + 24 * 60 * 60 * 1000 : 0;

      if (now < nextBonusTime) {
        return res.status(400).json({ error: 'Bonus is on cooldown' });
      }

      const bonusReward = settings.dailyBonus;
      const updated = await dbService.updateUser(telegramId, {
        balance: user.balance + bonusReward,
        lastDailyBonusClaim: new Date(now).toISOString()
      });

      await dbService.addAdminLog('system', 'DAILY_BONUS_WEBAPP', `WebApp: User ${user.username} claimed daily bonus of ${bonusReward} BDT.`);

      res.json({ user: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 2e. Mini App: Direct Withdrawal Submission
  app.post('/api/bot/withdraw', async (req, res) => {
    try {
      const { telegramId, fullName, mobileNumber, paymentMethod, accountNumber } = req.body;
      const user = await dbService.getUser(telegramId);
      if (!user) return res.status(404).json({ error: 'User not found' });
      if (user.isBanned) return res.status(403).json({ error: 'Banned' });

      const settings = await dbService.getSettings();
      if (user.balance < settings.minWithdrawal) {
         return res.status(400).json({ error: `Minimum withdrawal is ${settings.minWithdrawal} BDT` });
      }

      const withdrawAmount = user.balance; // Withdraw everything

      // Deduct
      const updated = await dbService.updateUser(telegramId, {
        balance: 0
      });

      // Create Withdrawal
      await dbService.addWithdrawal({
        userId: telegramId,
        username: user.username,
        fullName,
        mobileNumber,
        paymentMethod,
        accountNumber,
        amount: withdrawAmount
      });

      await dbService.addAdminLog('system', 'WITHDRAWAL_REQUEST_WEBAPP', `WebApp: User ${user.username} submitted withdrawal of ${withdrawAmount} BDT via ${paymentMethod}.`);

      res.json({ user: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 3. Admin: Stats Dashboard
  app.get('/api/admin/stats', async (req, res) => {
    try {
      const users = await dbService.getAllUsers();
      const withdrawals = await dbService.getWithdrawals();
      const settings = await dbService.getSettings();

      const totalUsers = users.length;
      const activeUsers = users.filter(u => !u.isBanned).length;
      const pendingWithdrawals = withdrawals.filter(w => w.status === 'Pending').length;
      const totalWithdrawnAmount = withdrawals
        .filter(w => w.status === 'Approved')
        .reduce((sum, w) => sum + w.amount, 0);

      res.json({
        totalUsers,
        activeUsers,
        pendingWithdrawals,
        totalWithdrawnAmount,
        settings
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 4. Admin: Get all users
  app.get('/api/admin/users', async (req, res) => {
    try {
      const users = await dbService.getAllUsers();
      res.json({ users });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 5. Admin: Edit user balance (Add/Remove Balance)
  app.post('/api/admin/users/balance', async (req, res) => {
    try {
      const { telegramId, amount, action } = req.body; // action: 'add' | 'remove'
      const user = await dbService.getUser(telegramId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      const numAmount = Number(amount);
      if (isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ error: 'Invalid amount' });
      }

      let newBalance = user.balance;
      if (action === 'add') {
        newBalance += numAmount;
      } else {
        newBalance = Math.max(0, user.balance - numAmount);
      }

      const updated = await dbService.updateUser(telegramId, { balance: newBalance });
      await dbService.addAdminLog('admin', 'MANUAL_BALANCE_ADJUST', `${action === 'add' ? 'Added' : 'Removed'} ${numAmount} BDT to user ${user.username}. New balance: ${newBalance} BDT.`);

      res.json({ user: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 6. Admin: Ban/Unban user
  app.post('/api/admin/users/ban', async (req, res) => {
    try {
      const { telegramId, isBanned } = req.body;
      const user = await dbService.getUser(telegramId);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      const updated = await dbService.updateUser(telegramId, { isBanned });
      await dbService.addAdminLog('admin', isBanned ? 'BAN_USER' : 'UNBAN_USER', `${isBanned ? 'Banned' : 'Unbanned'} user ${user.username} (ID: ${telegramId}).`);

      res.json({ user: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 7. Admin: Get Withdrawals
  app.get('/api/admin/withdrawals', async (req, res) => {
    try {
      const withdrawals = await dbService.getWithdrawals();
      res.json({ withdrawals });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 8. Admin: Resolve Withdrawal (Approve/Reject)
  app.post('/api/admin/withdrawals/resolve', async (req, res) => {
    try {
      const { id, status } = req.body; // status: 'Approved' | 'Rejected'
      if (status !== 'Approved' && status !== 'Rejected') {
        return res.status(400).json({ error: 'Invalid resolution status' });
      }

      const withdrawal = (await dbService.getWithdrawals()).find(w => w.id === id);
      if (!withdrawal) {
        return res.status(404).json({ error: 'Withdrawal request not found' });
      }

      if (withdrawal.status !== 'Pending') {
        return res.status(400).json({ error: 'Withdrawal request is already resolved' });
      }

      const resolved = await dbService.updateWithdrawalStatus(id, status);
      
      const user = await dbService.getUser(withdrawal.userId);
      if (user) {
        if (status === 'Approved') {
          // Update total withdrawn metrics
          await dbService.updateUser(withdrawal.userId, {
            totalWithdrawn: user.totalWithdrawn + withdrawal.amount
          });
        } else {
          // Refund balance to user
          await dbService.updateUser(withdrawal.userId, {
            balance: user.balance + withdrawal.amount
          });
        }
      }

      await dbService.addAdminLog('admin', `WITHDRAWAL_${status.toUpperCase()}`, `${status} withdrawal request ${id} for ${withdrawal.amount} BDT for user @${withdrawal.username}.`);

      res.json({ withdrawal: resolved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 9. Admin: Update Settings
  app.post('/api/admin/settings', async (req, res) => {
    try {
      const { miningReward, referralReward, minWithdrawal, forceJoinChannel, dailyBonus, isMaintenance } = req.body;
      
      const updates: any = {};
      if (miningReward !== undefined) updates.miningReward = Number(miningReward);
      if (referralReward !== undefined) updates.referralReward = Number(referralReward);
      if (minWithdrawal !== undefined) updates.minWithdrawal = Number(minWithdrawal);
      if (forceJoinChannel !== undefined) updates.forceJoinChannel = forceJoinChannel;
      if (dailyBonus !== undefined) updates.dailyBonus = Number(dailyBonus);
      if (isMaintenance !== undefined) updates.isMaintenance = Boolean(isMaintenance);

      const settings = await dbService.updateSettings(updates);
      await dbService.addAdminLog('admin', 'UPDATE_SETTINGS', `Updated bot rules & settings: ${JSON.stringify(updates)}`);

      res.json({ settings });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 10. Admin: Get logs
  app.get('/api/admin/logs', async (req, res) => {
    try {
      const logs = await dbService.getAdminLogs();
      res.json({ logs });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 11. Admin: Broadcast Message (Appends log and alert message to users)
  app.post('/api/admin/broadcast', async (req, res) => {
    try {
      const { message } = req.body;
      if (!message) {
        return res.status(400).json({ error: 'Missing broadcast message' });
      }

      const users = await dbService.getAllUsers();
      await dbService.addAdminLog('admin', 'BROADCAST_MESSAGE', `Sent broadcast to ${users.length} miners: "${message.substring(0, 50)}..."`);
      
      res.json({ success: true, count: users.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // 12. Admin: Reset Database
  app.post('/api/admin/reset', async (req, res) => {
    try {
      await dbService.resetDatabase();
      res.json({ success: true, message: 'Database reset successfully' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });


  // --- TELEGRAF REAL BOT INITIALIZATION ---
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (botToken) {
    try {
      console.log('TELEGRAM_BOT_TOKEN found. Launching live Telegraf engine...');
      initRealTelegrafBot(botToken);
    } catch (err: any) {
      console.error('Failed to launch live Telegraf bot:', err.message);
    }
  } else {
    console.log('No TELEGRAM_BOT_TOKEN found in environment. Real-world long polling is inactive. Web Simulation remains fully responsive.');
  }


  // --- VITE WEB APP INTEGRATION ---
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Bound to port 3000 and 0.0.0.0
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Telegram Bot Simulator Server running on http://localhost:${PORT}`);
  });
}

startServer();
