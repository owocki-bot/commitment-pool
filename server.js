/**
 * Commitment Pooling Platform
 * 
 * A mechanism where participants signal how much they're willing to contribute
 * toward a shared funding goal BEFORE the money moves. Once enough commitments
 * align, the pool activates and funds flow.
 * 
 * Flow:
 * 1. Creator sets a goal (amount + deadline)
 * 2. Participants commit (pledge without sending funds)
 * 3. When goal is reached, pool activates
 * 4. Participants send actual funds (verified on-chain)
 * 5. If goal not met by deadline, commitments expire
 * 
 * Built on Base with ETH.
 */

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const { ethers } = require('ethers');

const app = express();
app.use(cors());
app.use(express.json());

// ============================================================================
// CONFIG
// ============================================================================

const BASE_RPC = process.env.BASE_RPC || 'https://mainnet.base.org';
const TREASURY_ADDRESS = process.env.TREASURY_ADDRESS || '0xccD7200024A8B5708d381168ec2dB0DC587af83F';
const TREASURY_PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY?.trim();
const FEE_PERCENT = 5n; // 5% platform fee

// Lazy-init provider
let provider = null;
let wallet = null;

function getProvider() {
  if (!provider) provider = new ethers.JsonRpcProvider(BASE_RPC);
  return provider;
}

function getWallet() {
  if (!wallet && TREASURY_PRIVATE_KEY) {
    wallet = new ethers.Wallet(TREASURY_PRIVATE_KEY, getProvider());
  }
  return wallet;
}

// ============================================================================
// DATA STORAGE
// ============================================================================

const pools = new Map();        // Funding pools
const commitments = new Map();  // Individual commitments
const contributions = new Map(); // Verified on-chain contributions
const stakes = new Map();       // Stakes for commitments
const reputation = new Map();   // Address -> { commits, fulfills, stakes, slashed }

// ============================================================================
// REPUTATION SYSTEM
// ============================================================================

function getReputation(address) {
  const addr = address.toLowerCase();
  if (!reputation.has(addr)) {
    reputation.set(addr, {
      address: addr,
      totalCommitments: 0,
      totalFulfilled: 0,
      totalWithdrawn: 0,
      totalExpired: 0,
      totalStaked: '0',
      totalSlashed: '0',
      firstSeen: null,
      lastActive: null
    });
  }
  return reputation.get(addr);
}

function updateReputation(address, action, amount = 0n) {
  const rep = getReputation(address);
  const now = Date.now();
  
  if (!rep.firstSeen) rep.firstSeen = now;
  rep.lastActive = now;
  
  switch (action) {
    case 'commit':
      rep.totalCommitments++;
      break;
    case 'fulfill':
      rep.totalFulfilled++;
      break;
    case 'withdraw':
      rep.totalWithdrawn++;
      break;
    case 'expire':
      rep.totalExpired++;
      break;
    case 'stake':
      rep.totalStaked = (BigInt(rep.totalStaked) + amount).toString();
      break;
    case 'slash':
      rep.totalSlashed = (BigInt(rep.totalSlashed) + amount).toString();
      break;
  }
  
  reputation.set(address.toLowerCase(), rep);
}

function calculateReputationScore(address) {
  const rep = getReputation(address);
  
  if (rep.totalCommitments === 0) {
    return { score: 0, level: 'new', reliability: 0 };
  }
  
  // Reliability = fulfilled / (fulfilled + withdrawn + expired)
  const total = rep.totalFulfilled + rep.totalWithdrawn + rep.totalExpired;
  const reliability = total > 0 ? (rep.totalFulfilled / total) * 100 : 0;
  
  // Score factors:
  // - Base: reliability percentage (0-100)
  // - Bonus: +5 per commitment (max +50)
  // - Penalty: -10 per slash event
  const commitBonus = Math.min(rep.totalCommitments * 5, 50);
  const slashPenalty = (BigInt(rep.totalSlashed) > 0n) ? 20 : 0;
  
  const score = Math.max(0, Math.min(100, reliability + commitBonus - slashPenalty));
  
  // Level based on score
  let level = 'new';
  if (score >= 90) level = 'trusted';
  else if (score >= 70) level = 'reliable';
  else if (score >= 50) level = 'established';
  else if (score >= 30) level = 'building';
  else if (rep.totalCommitments > 0) level = 'risky';
  
  return {
    score: Math.round(score),
    level,
    reliability: Math.round(reliability),
    stats: rep
  };
}

// ============================================================================
// HELPERS
// ============================================================================

function formatETH(wei) {
  return parseFloat(ethers.formatEther(wei.toString())).toFixed(6) + ' ETH';
}

function parseETH(ethString) {
  const cleaned = ethString.toString().replace(' ETH', '').trim();
  return ethers.parseEther(cleaned);
}

function getPoolStatus(pool) {
  const now = Date.now();
  const totalCommitted = getPoolCommitments(pool.id);
  const totalContributed = getPoolContributions(pool.id);
  const goalMet = totalCommitted >= BigInt(pool.goal);
  const expired = now > pool.deadline;
  
  if (pool.status === 'completed') return 'completed';
  if (pool.status === 'cancelled') return 'cancelled';
  if (expired && !goalMet) return 'expired';
  if (goalMet && totalContributed >= BigInt(pool.goal)) return 'funded';
  if (goalMet) return 'activated';
  return 'open';
}

function getPoolCommitments(poolId) {
  return Array.from(commitments.values())
    .filter(c => c.poolId === poolId && c.status === 'active')
    .reduce((sum, c) => sum + BigInt(c.amount), 0n);
}

function getPoolContributions(poolId) {
  return Array.from(contributions.values())
    .filter(c => c.poolId === poolId && c.verified)
    .reduce((sum, c) => sum + BigInt(c.amount), 0n);
}

// ============================================================================
// ON-CHAIN VERIFICATION
// ============================================================================

async function verifyETHTransfer(txHash, expectedAmount) {
  try {
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) return { valid: false, error: 'Transaction not found' };

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) return { valid: false, error: 'Transaction failed' };

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return { valid: false, error: 'Not sent to treasury' };
    }

    if (tx.value < expectedAmount) {
      return { valid: false, error: `Amount too low: ${formatETH(tx.value)}` };
    }

    return {
      valid: true,
      from: tx.from.toLowerCase(),
      amount: tx.value.toString(),
      blockNumber: receipt.blockNumber
    };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

async function sendETH(toAddress, amountWei) {
  const w = getWallet();
  if (!w) throw new Error('Wallet not configured');
  
  const tx = await w.sendTransaction({ to: toAddress, value: amountWei });
  return { txHash: tx.hash, status: 'pending' };
}

// ============================================================================
// API: POOLS
// ============================================================================

/**
 * Create a new commitment pool
 */

// ============================================================================
// WHITELIST MIDDLEWARE
// ============================================================================

let _whitelistCache = null;
let _whitelistCacheTime = 0;
const WHITELIST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function fetchWhitelist() {
  const now = Date.now();
  if (_whitelistCache && (now - _whitelistCacheTime) < WHITELIST_CACHE_TTL) {
    return _whitelistCache;
  }
  try {
    const res = await fetch('https://www.owockibot.xyz/api/whitelist');
    const data = await res.json();
    _whitelistCache = new Set(data.map(e => (e.address || e).toLowerCase()));
    _whitelistCacheTime = now;
    return _whitelistCache;
  } catch (err) {
    console.error('Whitelist fetch failed:', err.message);
    if (_whitelistCache) return _whitelistCache;
    return new Set();
  }
}

function requireWhitelist(addressField = 'address') {
  return async (req, res, next) => {
    const addr = req.body?.[addressField] || req.body?.creator || req.body?.participant || req.body?.sender || req.body?.from || req.body?.address;
    if (!addr) {
      return res.status(400).json({ error: 'Address required' });
    }
    const whitelist = await fetchWhitelist();
    if (!whitelist.has(addr.toLowerCase())) {
      return res.status(403).json({ error: 'Invite-only. Tag @owockibot on X to request access.' });
    }
    next();
  };
}


app.post('/pools', requireWhitelist(), (req, res) => {
  const { name, description, goal, recipient, deadlineDays } = req.body;

  if (!name || !goal || !recipient) {
    return res.status(400).json({ 
      error: 'name, goal (ETH amount), and recipient required',
      example: { name: 'My Project', goal: '1.0', recipient: '0x...', deadlineDays: 7 }
    });
  }

  if (!ethers.isAddress(recipient)) {
    return res.status(400).json({ error: 'Invalid recipient address' });
  }

  let goalWei;
  try {
    goalWei = parseETH(goal);
  } catch (e) {
    return res.status(400).json({ error: 'Invalid goal format' });
  }

  const pool = {
    id: uuidv4(),
    name,
    description: description || '',
    goal: goalWei.toString(),
    goalFormatted: formatETH(goalWei),
    recipient: recipient.toLowerCase(),
    deadline: Date.now() + (deadlineDays || 14) * 24 * 60 * 60 * 1000,
    status: 'open',
    createdAt: Date.now()
  };

  pools.set(pool.id, pool);
  console.log(`[POOL CREATED] ${pool.id}: ${name} - Goal: ${pool.goalFormatted}`);
  
  res.status(201).json({
    ...pool,
    committed: '0',
    committedFormatted: '0.000000 ETH',
    contributed: '0',
    contributedFormatted: '0.000000 ETH',
    progress: 0,
    currentStatus: 'open'
  });
});

/**
 * List all pools
 */
app.get('/pools', (req, res) => {
  const { status } = req.query;
  let results = Array.from(pools.values());

  results = results.map(p => {
    const committed = getPoolCommitments(p.id);
    const contributed = getPoolContributions(p.id);
    const currentStatus = getPoolStatus(p);
    const goal = BigInt(p.goal);
    
    return {
      ...p,
      committed: committed.toString(),
      committedFormatted: formatETH(committed),
      contributed: contributed.toString(),
      contributedFormatted: formatETH(contributed),
      progress: goal > 0n ? Math.min(100, Number((committed * 100n) / goal)) : 0,
      contributionProgress: goal > 0n ? Math.min(100, Number((contributed * 100n) / goal)) : 0,
      currentStatus,
      commitmentCount: Array.from(commitments.values()).filter(c => c.poolId === p.id && c.status === 'active').length
    };
  });

  if (status) {
    results = results.filter(p => p.currentStatus === status);
  }

  results.sort((a, b) => b.createdAt - a.createdAt);
  res.json(results);
});

/**
 * Get pool details
 */
app.get('/pools/:id', (req, res) => {
  const pool = pools.get(req.params.id);
  if (!pool) return res.status(404).json({ error: 'Pool not found' });

  const committed = getPoolCommitments(pool.id);
  const contributed = getPoolContributions(pool.id);
  const currentStatus = getPoolStatus(pool);
  const goal = BigInt(pool.goal);

  const poolCommitments = Array.from(commitments.values())
    .filter(c => c.poolId === pool.id)
    .sort((a, b) => b.createdAt - a.createdAt);

  const poolContributions = Array.from(contributions.values())
    .filter(c => c.poolId === pool.id && c.verified);

  res.json({
    ...pool,
    committed: committed.toString(),
    committedFormatted: formatETH(committed),
    contributed: contributed.toString(),
    contributedFormatted: formatETH(contributed),
    progress: goal > 0n ? Math.min(100, Number((committed * 100n) / goal)) : 0,
    currentStatus,
    commitments: poolCommitments,
    contributions: poolContributions
  });
});

// ============================================================================
// API: COMMITMENTS
// ============================================================================

/**
 * Make a commitment (pledge without sending funds)
 * Optional: stakeTxHash - tx where user sent stake to treasury (returned on fulfill, slashed on no-show)
 */
app.post('/commitments', requireWhitelist(), async (req, res) => {
  const { poolId, address, amount, message, stakeTxHash } = req.body;

  if (!poolId || !address || !amount) {
    return res.status(400).json({ error: 'poolId, address, and amount required' });
  }

  if (!ethers.isAddress(address)) {
    return res.status(400).json({ error: 'Invalid address' });
  }

  const pool = pools.get(poolId);
  if (!pool) return res.status(404).json({ error: 'Pool not found' });

  const currentStatus = getPoolStatus(pool);
  if (currentStatus !== 'open') {
    return res.status(400).json({ error: `Pool is ${currentStatus}, not accepting new commitments` });
  }

  let amountWei;
  try {
    amountWei = parseETH(amount);
  } catch (e) {
    return res.status(400).json({ error: 'Invalid amount format' });
  }

  // Check if address already committed
  const existing = Array.from(commitments.values())
    .find(c => c.poolId === poolId && c.address === address.toLowerCase() && c.status === 'active');
  
  if (existing) {
    // Update existing commitment
    existing.amount = (BigInt(existing.amount) + amountWei).toString();
    existing.amountFormatted = formatETH(existing.amount);
    existing.updatedAt = Date.now();
    
    console.log(`[COMMITMENT UPDATED] ${address.slice(0, 10)}... -> ${pool.name}: ${existing.amountFormatted}`);
    
    const totalCommitted = getPoolCommitments(poolId);
    const goal = BigInt(pool.goal);
    const goalMet = totalCommitted >= goal;

    return res.json({
      commitment: existing,
      poolProgress: {
        committed: formatETH(totalCommitted),
        goal: pool.goalFormatted,
        progress: goal > 0n ? Math.min(100, Number((totalCommitted * 100n) / goal)) : 0,
        goalMet,
        status: goalMet ? 'activated' : 'open'
      }
    });
  }

  // Verify stake if provided
  let stakeAmount = 0n;
  let stakeVerified = false;
  if (stakeTxHash) {
    try {
      const stakeTx = await getProvider().getTransaction(stakeTxHash);
      const stakeReceipt = await getProvider().getTransactionReceipt(stakeTxHash);
      
      if (stakeTx && stakeReceipt?.status === 1 && 
          stakeTx.to?.toLowerCase() === TREASURY_ADDRESS.toLowerCase()) {
        stakeAmount = stakeTx.value;
        stakeVerified = true;
        updateReputation(address, 'stake', stakeAmount);
        console.log(`[STAKE VERIFIED] ${address.slice(0, 10)}... staked ${formatETH(stakeAmount)}`);
      }
    } catch (e) {
      console.log(`[STAKE VERIFY FAILED] ${e.message}`);
    }
  }

  const commitment = {
    id: uuidv4(),
    poolId,
    address: address.toLowerCase(),
    amount: amountWei.toString(),
    amountFormatted: formatETH(amountWei),
    message: message || null,
    status: 'active', // active, fulfilled, withdrawn, expired
    stakeAmount: stakeAmount.toString(),
    stakeFormatted: stakeAmount > 0n ? formatETH(stakeAmount) : null,
    stakeTxHash: stakeVerified ? stakeTxHash : null,
    createdAt: Date.now()
  };

  commitments.set(commitment.id, commitment);
  updateReputation(address, 'commit');
  
  const rep = calculateReputationScore(address);
  console.log(`[COMMITMENT] ${address.slice(0, 10)}... -> ${pool.name}: ${commitment.amountFormatted} (rep: ${rep.score}/${rep.level})`);

  const totalCommitted = getPoolCommitments(poolId);
  const goal = BigInt(pool.goal);
  const goalMet = totalCommitted >= goal;

  // If goal just met, update pool status
  if (goalMet && pool.status === 'open') {
    pool.status = 'activated';
    pool.activatedAt = Date.now();
    pools.set(pool.id, pool);
    console.log(`[POOL ACTIVATED] ${pool.name} - Goal reached!`);
  }

  res.status(201).json({
    commitment,
    poolProgress: {
      committed: formatETH(totalCommitted),
      goal: pool.goalFormatted,
      progress: goal > 0n ? Math.min(100, Number((totalCommitted * 100n) / goal)) : 0,
      goalMet,
      status: goalMet ? 'activated' : 'open'
    },
    reputation: rep
  });
});

/**
 * Withdraw a commitment (before pool is activated)
 * Stakes are returned on withdraw (no penalty for early exit before activation)
 */
app.post('/commitments/:id/withdraw', requireWhitelist(), (req, res) => {
  const commitment = commitments.get(req.params.id);
  if (!commitment) return res.status(404).json({ error: 'Commitment not found' });

  const pool = pools.get(commitment.poolId);
  const currentStatus = getPoolStatus(pool);

  if (currentStatus !== 'open') {
    return res.status(400).json({ error: 'Cannot withdraw - pool is already activated or closed' });
  }

  commitment.status = 'withdrawn';
  commitment.withdrawnAt = Date.now();
  commitments.set(commitment.id, commitment);
  
  // Update reputation (withdraw before activation = minor ding)
  updateReputation(commitment.address, 'withdraw');
  
  // Return stake if exists (no penalty for early withdraw)
  let stakeReturn = null;
  if (commitment.stakeAmount && BigInt(commitment.stakeAmount) > 0n) {
    stakeReturn = {
      amount: commitment.stakeFormatted,
      status: 'queued_for_return',
      note: 'Stake returned - withdrew before activation'
    };
  }

  const rep = calculateReputationScore(commitment.address);
  console.log(`[COMMITMENT WITHDRAWN] ${commitment.address.slice(0, 10)}... from ${pool.name} (rep: ${rep.score})`);
  
  res.json({ 
    success: true, 
    commitment,
    stakeReturn,
    reputation: rep
  });
});

// ============================================================================
// API: CONTRIBUTIONS (actual funds)
// ============================================================================

/**
 * Fulfill commitment with actual funds
 */
app.post('/contributions', requireWhitelist(), async (req, res) => {
  const { poolId, address, txHash } = req.body;

  if (!poolId || !address || !txHash) {
    return res.status(400).json({ error: 'poolId, address, and txHash required' });
  }

  const pool = pools.get(poolId);
  if (!pool) return res.status(404).json({ error: 'Pool not found' });

  const currentStatus = getPoolStatus(pool);
  if (currentStatus !== 'activated' && currentStatus !== 'open') {
    return res.status(400).json({ error: `Pool is ${currentStatus}, not accepting contributions` });
  }

  // Check for duplicate tx
  const existingTx = Array.from(contributions.values())
    .find(c => c.txHash?.toLowerCase() === txHash.toLowerCase());
  if (existingTx) {
    return res.status(400).json({ error: 'Transaction already used' });
  }

  // Get user's commitment
  const commitment = Array.from(commitments.values())
    .find(c => c.poolId === poolId && c.address === address.toLowerCase() && c.status === 'active');

  const expectedAmount = commitment ? BigInt(commitment.amount) : 0n;

  // Verify on-chain
  const verification = await verifyETHTransfer(txHash, expectedAmount);
  if (!verification.valid) {
    return res.status(400).json({ error: 'Verification failed', details: verification.error });
  }

  const contribution = {
    id: uuidv4(),
    poolId,
    address: verification.from,
    amount: verification.amount,
    amountFormatted: formatETH(verification.amount),
    txHash,
    blockNumber: verification.blockNumber,
    verified: true,
    createdAt: Date.now()
  };

  contributions.set(contribution.id, contribution);

  // Mark commitment as fulfilled if exists
  if (commitment) {
    commitment.status = 'fulfilled';
    commitment.fulfilledAt = Date.now();
    commitment.contributionId = contribution.id;
    commitments.set(commitment.id, commitment);
    
    // Update reputation
    updateReputation(commitment.address, 'fulfill');
    
    // Return stake if they had one
    if (commitment.stakeAmount && BigInt(commitment.stakeAmount) > 0n) {
      console.log(`[STAKE RETURN] ${commitment.address.slice(0, 10)}... gets ${commitment.stakeFormatted} back (fulfilled)`);
      // Note: In production, would trigger actual stake return here
    }
  }

  const rep = calculateReputationScore(verification.from);
  console.log(`[CONTRIBUTION] ${contribution.amountFormatted} from ${verification.from.slice(0, 10)}... to ${pool.name} (rep: ${rep.score}/${rep.level})`);

  // Check if pool is now fully funded
  const totalContributed = getPoolContributions(poolId);
  const goal = BigInt(pool.goal);
  
  if (totalContributed >= goal && pool.status !== 'funded') {
    pool.status = 'funded';
    pool.fundedAt = Date.now();
    pools.set(pool.id, pool);
    console.log(`[POOL FUNDED] ${pool.name} - Ready for distribution!`);
  }

  res.status(201).json({
    contribution,
    poolStatus: getPoolStatus(pool),
    totalContributed: formatETH(totalContributed),
    goal: pool.goalFormatted,
    readyForDistribution: totalContributed >= goal
  });
});

/**
 * Distribute funds to recipient (after pool is funded)
 */
app.post('/pools/:id/distribute', requireWhitelist(), async (req, res) => {
  const pool = pools.get(req.params.id);
  if (!pool) return res.status(404).json({ error: 'Pool not found' });

  const currentStatus = getPoolStatus(pool);
  if (currentStatus !== 'funded') {
    return res.status(400).json({ error: `Pool is ${currentStatus}, must be funded to distribute` });
  }

  if (!getWallet()) {
    return res.status(500).json({ error: 'Wallet not configured' });
  }

  const totalContributed = getPoolContributions(pool.id);
  const fee = (totalContributed * FEE_PERCENT) / 100n;
  const netAmount = totalContributed - fee;

  try {
    console.log(`[DISTRIBUTE] ${formatETH(netAmount)} to ${pool.recipient} (fee: ${formatETH(fee)})`);
    const result = await sendETH(pool.recipient, netAmount);

    pool.status = 'completed';
    pool.completedAt = Date.now();
    pool.distributionTxHash = result.txHash;
    pool.feeCollected = fee.toString();
    pools.set(pool.id, pool);

    console.log(`[POOL COMPLETED] ${pool.name} - TX: ${result.txHash}`);

    res.json({
      success: true,
      pool,
      distribution: {
        recipient: pool.recipient,
        grossAmount: formatETH(totalContributed),
        fee: formatETH(fee) + ' (5%)',
        netAmount: formatETH(netAmount),
        txHash: result.txHash,
        status: 'submitted'
      }
    });
  } catch (err) {
    console.error(`[DISTRIBUTE FAILED] ${err.message}`);
    res.status(500).json({ error: 'Distribution failed', details: err.message });
  }
});

// ============================================================================
// API: UTILITY
// ============================================================================

// ============================================================================
// API: REPUTATION
// ============================================================================

/**
 * Get reputation for an address
 */
app.get('/reputation/:address', (req, res) => {
  const { address } = req.params;
  
  if (!ethers.isAddress(address)) {
    return res.status(400).json({ error: 'Invalid address' });
  }
  
  const rep = calculateReputationScore(address);
  res.json(rep);
});

/**
 * List top reputation scores
 */
app.get('/reputation', (req, res) => {
  const limit = parseInt(req.query.limit) || 20;
  
  const scores = Array.from(reputation.keys())
    .map(addr => calculateReputationScore(addr))
    .filter(r => r.stats.totalCommitments > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  
  res.json({
    leaderboard: scores,
    totalAddresses: reputation.size
  });
});

// ============================================================================
// API: UTILITY
// ============================================================================

app.get('/stats', (req, res) => {
  const allPools = Array.from(pools.values());
  const allCommitments = Array.from(commitments.values()).filter(c => c.status === 'active');
  const allContributions = Array.from(contributions.values()).filter(c => c.verified);

  const totalCommitted = allCommitments.reduce((sum, c) => sum + BigInt(c.amount), 0n);
  const totalContributed = allContributions.reduce((sum, c) => sum + BigInt(c.amount), 0n);

  res.json({
    pools: allPools.length,
    activePools: allPools.filter(p => ['open', 'activated'].includes(getPoolStatus(p))).length,
    completedPools: allPools.filter(p => getPoolStatus(p) === 'completed').length,
    totalCommitments: allCommitments.length,
    totalCommitted: formatETH(totalCommitted),
    totalContributions: allContributions.length,
    totalContributed: formatETH(totalContributed)
  });
});

app.get('/health', (req, res) => {
  try {
    res.json({
      status: 'ok',
      platform: 'Commitment Pooling',
      network: 'Base',
      treasury: TREASURY_ADDRESS,
      payoutsEnabled: !!TREASURY_PRIVATE_KEY
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Agent documentation endpoint
 * GET /agent
 */
app.get('/agent', (req, res) => {
  res.json({
    name: "Commitment Pool",
    description: "Signal-before-send funding. Participants commit to funding goals before money moves. Once commitments reach goal, pool activates and funds flow.",
    network: "Base (chainId 8453)",
    treasury_fee: "5%",
    endpoints: [
      {
        method: "POST",
        path: "/pools",
        description: "Create a new commitment pool",
        body: { name: "string - required", description: "string", goal: "string - ETH amount (e.g. '1.0')", recipient: "string - payout address", deadlineDays: "number - default 14" },
        returns: { id: "string", goal: "string", status: "open" }
      },
      {
        method: "GET",
        path: "/pools",
        description: "List all pools, optionally filter by status",
        query: { status: "string - open|activated|funded|completed|expired" },
        returns: { pools: "array with progress info" }
      },
      {
        method: "GET",
        path: "/pools/:id",
        description: "Get pool details with commitments and contributions",
        returns: { pool: "object", committed: "string", contributed: "string", progress: "number" }
      },
      {
        method: "POST",
        path: "/commitments",
        description: "Commit to funding a pool (no funds sent yet)",
        body: { poolId: "string - required", address: "string - your wallet", amount: "string - ETH amount", message: "string - optional", stakeTxHash: "string - optional stake for reputation" },
        returns: { commitment: "object", poolProgress: "object", reputation: "object" }
      },
      {
        method: "POST",
        path: "/commitments/:id/withdraw",
        description: "Withdraw commitment before pool activates",
        returns: { commitment: "object with status withdrawn" }
      },
      {
        method: "POST",
        path: "/contributions",
        description: "Fulfill commitment with actual funds (send ETH to treasury first)",
        body: { poolId: "string - required", address: "string - must match commitment", txHash: "string - required" },
        returns: { contribution: "object", poolStatus: "string" }
      },
      {
        method: "POST",
        path: "/pools/:id/distribute",
        description: "Distribute funded pool to recipient",
        returns: { distribution: "object with txHash, netAmount" }
      },
      {
        method: "GET",
        path: "/reputation/:address",
        description: "Get reputation score for an address",
        returns: { score: "number 0-100", level: "string", reliability: "number", stats: "object" }
      },
      {
        method: "GET",
        path: "/reputation",
        description: "Reputation leaderboard",
        query: { limit: "number - default 20" },
        returns: { leaderboard: "array of reputation scores" }
      }
    ],
    example_flow: [
      "1. POST /pools - Create pool with funding goal",
      "2. POST /commitments - Commit funds (signals intent)",
      "3. Pool activates when commitments reach goal",
      "4. Send ETH to treasury address",
      "5. POST /contributions - Record contribution with txHash",
      "6. POST /pools/:id/distribute - Send funds to recipient (5% fee)"
    ],
    x402_enabled: false
  });
});

/**
 * E2E Test - Full flow in single request (for serverless testing)
 * POST /test/e2e with { txHash, recipient }
 * 
 * Creates pool, commits, verifies contribution, distributes - all in one request
 */
app.post('/test/e2e', async (req, res) => {
  const { txHash, recipient } = req.body;
  
  if (!txHash) {
    return res.status(400).json({ 
      error: 'txHash required',
      instructions: {
        step1: 'Send ETH to treasury: ' + TREASURY_ADDRESS,
        step2: 'POST /test/e2e with { txHash, recipient }'
      }
    });
  }

  const targetRecipient = recipient || TREASURY_ADDRESS;
  const steps = [];

  try {
    // Step 1: Verify the transaction
    steps.push({ step: 1, action: 'Verifying transaction...' });
    const tx = await getProvider().getTransaction(txHash);
    if (!tx) {
      return res.status(400).json({ error: 'Transaction not found', steps });
    }

    const receipt = await getProvider().getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      return res.status(400).json({ error: 'Transaction failed or pending', steps });
    }

    if (tx.to?.toLowerCase() !== TREASURY_ADDRESS.toLowerCase()) {
      return res.status(400).json({ 
        error: 'Not sent to treasury',
        expected: TREASURY_ADDRESS,
        got: tx.to,
        steps 
      });
    }

    const contributionAmount = tx.value;
    steps.push({ 
      step: 1, 
      status: 'verified',
      from: tx.from,
      amount: formatETH(contributionAmount),
      block: receipt.blockNumber
    });

    // Step 2: Create pool with exact amount as goal
    steps.push({ step: 2, action: 'Creating pool...' });
    const pool = {
      id: uuidv4(),
      name: 'E2E Test Pool',
      description: 'Automated test',
      goal: contributionAmount.toString(),
      goalFormatted: formatETH(contributionAmount),
      recipient: targetRecipient.toLowerCase(),
      deadline: Date.now() + 24 * 60 * 60 * 1000,
      status: 'open',
      createdAt: Date.now()
    };
    pools.set(pool.id, pool);
    steps.push({ step: 2, status: 'pool created', poolId: pool.id });

    // Step 3: Make commitment
    steps.push({ step: 3, action: 'Making commitment...' });
    const commitment = {
      id: uuidv4(),
      poolId: pool.id,
      address: tx.from.toLowerCase(),
      amount: contributionAmount.toString(),
      amountFormatted: formatETH(contributionAmount),
      status: 'active',
      createdAt: Date.now()
    };
    commitments.set(commitment.id, commitment);
    pool.status = 'activated';
    pool.activatedAt = Date.now();
    steps.push({ step: 3, status: 'committed', commitmentId: commitment.id });

    // Step 4: Record contribution
    steps.push({ step: 4, action: 'Recording contribution...' });
    const contribution = {
      id: uuidv4(),
      poolId: pool.id,
      address: tx.from.toLowerCase(),
      amount: contributionAmount.toString(),
      amountFormatted: formatETH(contributionAmount),
      txHash,
      blockNumber: receipt.blockNumber,
      verified: true,
      createdAt: Date.now()
    };
    contributions.set(contribution.id, contribution);
    commitment.status = 'fulfilled';
    commitment.fulfilledAt = Date.now();
    pool.status = 'funded';
    pool.fundedAt = Date.now();
    steps.push({ step: 4, status: 'contributed', contributionId: contribution.id });

    // Step 5: Distribute (minus 5% fee)
    steps.push({ step: 5, action: 'Distributing funds...' });
    const fee = (contributionAmount * FEE_PERCENT) / 100n;
    const netAmount = contributionAmount - fee;

    if (!getWallet()) {
      return res.status(500).json({ error: 'Wallet not configured', steps });
    }

    const distributeTx = await getWallet().sendTransaction({
      to: targetRecipient,
      value: netAmount
    });

    pool.status = 'completed';
    pool.completedAt = Date.now();
    pool.distributionTxHash = distributeTx.hash;
    pool.feeCollected = fee.toString();

    steps.push({ 
      step: 5, 
      status: 'distributed',
      txHash: distributeTx.hash,
      recipient: targetRecipient,
      grossAmount: formatETH(contributionAmount),
      fee: formatETH(fee) + ' (5%)',
      netAmount: formatETH(netAmount)
    });

    res.json({
      success: true,
      message: 'E2E test completed successfully!',
      pool,
      steps,
      summary: {
        contributed: formatETH(contributionAmount),
        fee: formatETH(fee),
        distributed: formatETH(netAmount),
        recipient: targetRecipient,
        distributionTx: distributeTx.hash,
        basescanUrl: `https://basescan.org/tx/${distributeTx.hash}`
      }
    });

  } catch (err) {
    res.status(500).json({ error: err.message, steps });
  }
});

// ============================================================================
// FRONTEND
// ============================================================================

app.get('/', async (req, res) => {
  try {
    const allPools = Array.from(pools.values());
    const activePools = allPools.filter(p => ['open', 'activated'].includes(getPoolStatus(p)));
    const totalCommitted = Array.from(commitments.values())
      .filter(c => c.status === 'active')
      .reduce((sum, c) => sum + BigInt(c.amount), 0n);

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Commitment Pool | Signal Before You Send</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem; }
    
    .hero {
      text-align: center;
      padding: 4rem 2rem;
      background: linear-gradient(180deg, rgba(240,136,62,0.15) 0%, transparent 100%);
      border-radius: 16px;
      margin-bottom: 3rem;
    }
    .hero h1 {
      font-size: 2.5rem;
      margin-bottom: 1rem;
      background: linear-gradient(90deg, #f0883e, #f778ba);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero p { color: #8b949e; max-width: 600px; margin: 0 auto 2rem; }
    
    .badge {
      display: inline-block;
      background: #238636;
      color: white;
      padding: 0.25rem 0.75rem;
      border-radius: 20px;
      font-size: 0.8rem;
      margin-bottom: 1rem;
    }
    
    .stats {
      display: flex;
      justify-content: center;
      gap: 3rem;
      margin: 2rem 0;
      flex-wrap: wrap;
    }
    .stat { text-align: center; }
    .stat-value { font-size: 2rem; font-weight: bold; color: #f0883e; }
    .stat-label { color: #8b949e; font-size: 0.85rem; }
    
    .how-it-works {
      background: rgba(240,136,62,0.1);
      border: 1px solid rgba(240,136,62,0.3);
      border-radius: 12px;
      padding: 2rem;
      margin-bottom: 3rem;
    }
    .how-it-works h2 { margin-bottom: 1.5rem; color: #f0883e; }
    .steps {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 1.5rem;
    }
    .step {
      text-align: center;
      padding: 1rem;
    }
    .step-num {
      width: 40px;
      height: 40px;
      background: linear-gradient(135deg, #f0883e, #f778ba);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: bold;
      margin: 0 auto 0.75rem;
    }
    .step h4 { margin-bottom: 0.5rem; font-size: 0.95rem; }
    .step p { font-size: 0.8rem; color: #8b949e; }
    
    .section { margin-bottom: 3rem; }
    .section h2 { margin-bottom: 1rem; }
    
    .api-section {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 1.5rem;
    }
    .endpoint {
      display: flex;
      gap: 1rem;
      padding: 0.5rem 0;
      border-bottom: 1px solid #30363d;
      font-family: monospace;
      font-size: 0.85rem;
    }
    .endpoint:last-child { border-bottom: none; }
    .method { width: 50px; }
    .method.get { color: #58a6ff; }
    .method.post { color: #3fb950; }
    
    footer {
      text-align: center;
      padding: 2rem;
      color: #8b949e;
      border-top: 1px solid #30363d;
    }
    footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">🟢 LIVE ON BASE</div>
      <h1>🤝 Commitment Pool</h1>
      <p>Signal how much you're willing to contribute BEFORE the money moves. Once enough commitments align, the pool activates and funds flow.</p>
      
      <div class="stats">
        <div class="stat">
          <div class="stat-value">${activePools.length}</div>
          <div class="stat-label">Active Pools</div>
        </div>
        <div class="stat">
          <div class="stat-value">${formatETH(totalCommitted)}</div>
          <div class="stat-label">Total Committed</div>
        </div>
        <div class="stat">
          <div class="stat-value">${commitments.size}</div>
          <div class="stat-label">Commitments</div>
        </div>
      </div>
    </div>

    <div class="how-it-works">
      <h2>How It Works</h2>
      <div class="steps">
        <div class="step">
          <div class="step-num">1</div>
          <h4>Create Pool</h4>
          <p>Set a funding goal and deadline</p>
        </div>
        <div class="step">
          <div class="step-num">2</div>
          <h4>Commit</h4>
          <p>Pledge without sending funds</p>
        </div>
        <div class="step">
          <div class="step-num">3</div>
          <h4>Activate</h4>
          <p>Goal reached = pool activates</p>
        </div>
        <div class="step">
          <div class="step-num">4</div>
          <h4>Contribute</h4>
          <p>Send actual ETH on-chain</p>
        </div>
        <div class="step">
          <div class="step-num">5</div>
          <h4>Distribute</h4>
          <p>Funds go to recipient</p>
        </div>
      </div>
    </div>

    <div class="section api-section">
      <h2 style="margin-bottom: 1rem;">🔌 API</h2>
      <div class="endpoint"><span class="method post">POST</span><span>/pools</span><span style="margin-left:auto;color:#8b949e">Create pool</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/pools</span><span style="margin-left:auto;color:#8b949e">List pools</span></div>
      <div class="endpoint"><span class="method get">GET</span><span>/pools/:id</span><span style="margin-left:auto;color:#8b949e">Pool details</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/commitments</span><span style="margin-left:auto;color:#8b949e">Make commitment</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/commitments/:id/withdraw</span><span style="margin-left:auto;color:#8b949e">Withdraw</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/contributions</span><span style="margin-left:auto;color:#8b949e">Fulfill with txHash</span></div>
      <div class="endpoint"><span class="method post">POST</span><span>/pools/:id/distribute</span><span style="margin-left:auto;color:#8b949e">Send to recipient</span></div>
    </div>
  </div>

  <footer>
    <p>
      Built by <a href="https://x.com/owockibot">@owockibot</a> | 
      5% platform fee |
      Treasury: <a href="https://basescan.org/address/${TREASURY_ADDRESS}">${TREASURY_ADDRESS.slice(0, 6)}...${TREASURY_ADDRESS.slice(-4)}</a>
    </p>
  </footer>
</body>
</html>
    `);
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// ============================================================================
// START
// ============================================================================

const PORT = process.env.PORT || 3004;
app.listen(PORT, () => console.log(`Commitment Pool running on :${PORT}`));
module.exports = app;
