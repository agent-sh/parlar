mod aec;
mod audio;
mod config;
mod listen;
mod models;
mod openai;
mod rec;
mod speak;
mod stt;
mod turn;
mod vad;
mod vocab;
mod wav;

use std::sync::Arc;

use anyhow::Result;
use clap::{Parser, Subcommand};

use parlar::{client, daemon, voice};

#[derive(Parser)]
#[command(name = "parlard", version, about = "parlar daemon")]
struct Cli {
    #[command(subcommand)]
    cmd: Option<Cmd>,
    /// Speak through a program that reads text on stdin instead of the built-in voice.
    #[arg(long, num_args = 1.., allow_hyphen_values = true)]
    voice_cmd: Vec<String>,
    /// No audio output.
    #[arg(long)]
    silent: bool,
    /// No mic: utterances only through `parlar ctl hear`.
    #[arg(long)]
    no_mic: bool,
    /// Windows: start in the background without a console and exit (what login runs).
    #[arg(long, hide = true)]
    detach: bool,
    /// Input device (substring of its name, or its id). Default: the system default.
    #[arg(long)]
    input: Option<String>,
    /// Output device (substring of its name, or its id).
    #[arg(long)]
    output: Option<String>,
    /// The voice (default: [voice] name in config.toml, else kokoro_af_heart for English).
    #[arg(long)]
    voice: Option<String>,
    /// Turn off echo cancellation (use with headphones, or to compare).
    #[arg(long)]
    no_aec: bool,
    /// Test input: play these WAV files into the listener at real-time pace, in order, with
    /// silence after each, instead of using the mic.
    #[arg(long, num_args = 1..)]
    input_wav: Vec<std::path::PathBuf>,
    /// Seconds before the first test WAV plays.
    #[arg(long, default_value_t = 0.0)]
    input_delay: f32,
    /// Seconds of silence after each test WAV.
    #[arg(long, default_value_t = 2.5)]
    input_gap: f32,
}

#[derive(Subcommand)]
enum Cmd {
    /// Download the speech models.
    Fetch {
        #[arg(long)]
        voice: Option<String>,
    },
    /// Print the settings in use and where they come from.
    Config,
    /// List audio devices.
    Devices,
    /// Install and start the systemd user service that runs this parlard.
    Service,
    /// Write a WAV through the capture cleanup (noise suppression, gain), for inspection.
    Clean { wav: std::path::PathBuf, out: std::path::PathBuf },
    /// Run a mic recording through echo cancellation against what the speaker played, for tuning
    /// on a real room: `far` is the played audio, already on the mic's timeline.
    Echo {
        far: std::path::PathBuf,
        mic: std::path::PathBuf,
        out: std::path::PathBuf,
        /// Feed the far end this much earlier than the mic hears it, as the speaker callback does.
        #[arg(long, default_value_t = 0)]
        lead_ms: u32,
    },
    /// Transcribe WAVs with the recognizer in config.toml (or --engine) and report the time.
    Final {
        #[arg(required = true)]
        wav: Vec<std::path::PathBuf>,
        /// local (Phonon-2, ONNX) or openai; default: `[recognizer] engine`.
        #[arg(long)]
        engine: Option<String>,
        /// Model directory in the onnx-asr layout.
        #[arg(long)]
        model: Option<std::path::PathBuf>,
        #[arg(long, default_value_t = 4)]
        threads: usize,
    },
    /// Score a 16 kHz WAV with the end-of-turn model and dump its features.
    Turn {
        wav: std::path::PathBuf,
        /// Write the features as little-endian f32 here.
        #[arg(long)]
        dump: Option<std::path::PathBuf>,
    },
    /// Synthesize text to a WAV file and report timing (time to first audio per sentence).
    Speak {
        text: String,
        #[arg(long, default_value = "parlar-speak.wav")]
        out: std::path::PathBuf,
        #[arg(long)]
        voice: Option<String>,
        /// local (Kokoro) or openai; default: `[voice] engine`.
        #[arg(long)]
        engine: Option<String>,
        /// One synthesis call per sentence instead of streamed chunks.
        #[arg(long)]
        sentences: bool,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    #[cfg(windows)]
    if cli.detach {
        return detach();
    }
    let cfg = config::load()?;
    match cli.cmd {
        Some(Cmd::Fetch { voice }) => return models::fetch(&voice_name(voice)),
        Some(Cmd::Config) => {
            let l = cfg.language();
            println!(
                "config file: {}{}",
                config::path().display(),
                if config::path().exists() { "" } else { " (not present, defaults)" }
            );
            println!("language:    {}", l.code);
            let src = |set: bool| if set { "config.toml" } else { "default" };
            let fb = |f: config::Fallback| match f {
                config::Fallback::Local => "local",
                config::Fallback::None => "none",
            };
            let openai_rec = cfg.recognizer_engine() == config::Engine::OpenAi;
            let local_rec = format!("{} ({})", cfg.recognizer(), models::final_dir().display());
            match openai_rec {
                true => {
                    println!("recognizer:  openai {} ({})", cfg.stt_model(), src(cfg.recognizer.engine.is_some()));
                    println!(
                        "  fallback = {:?}  ({}), local engine {local_rec}",
                        fb(cfg.recognizer_fallback()),
                        src(cfg.recognizer.fallback.is_some())
                    );
                    for s in cfg.openai_settings(false) {
                        println!("  {} = {}  ({})", s.key, openai::scrub(&s.value), s.from);
                    }
                }
                false => println!("recognizer:  local {local_rec} ({})", src(cfg.recognizer.engine.is_some())),
            }
            let kokoro = format!("{} ({})", voice_name(None).if_empty("libmoonshine's default"), l.tts.unwrap_or("-"));
            if !cfg.voice.command.is_empty() {
                println!("voice:       command {:?} (config.toml)", cfg.voice.command);
            } else if cfg.voice_engine() == config::Engine::OpenAi {
                println!("voice:       openai {} ({})", cfg.tts_model(), src(cfg.voice.engine.is_some()));
                println!(
                    "  fallback = {:?}  ({}), local voice {kokoro}",
                    fb(cfg.voice_fallback()),
                    src(cfg.voice.fallback.is_some())
                );
                for s in cfg.openai_settings(true) {
                    println!("  {} = {}  ({})", s.key, openai::scrub(&s.value), s.from);
                }
            } else {
                println!("voice:       local {kokoro} ({})", src(cfg.voice.engine.is_some()));
            }
            return Ok(());
        }
        Some(Cmd::Speak { text, out, voice, engine, sentences }) => {
            if engine_arg(engine.as_deref(), cfg.voice_engine())? == config::Engine::OpenAi {
                return speak_openai(&text, &out);
            }
            return speak(&text, &out, &voice_name(voice), sentences);
        }
        Some(Cmd::Final { wav, engine, model, threads }) => {
            let openai = engine_arg(engine.as_deref(), cfg.recognizer_engine())? == config::Engine::OpenAi;
            let t0 = std::time::Instant::now();
            let (mut local, remote) = if openai {
                let r = openai::Stt::from_config(cfg);
                let cwd = std::env::current_dir()?;
                let terms = vocab::Vocab::from_dir(&cwd, 0).terms;
                r.warm(&terms)?;
                (None, Some((r, terms)))
            } else {
                let dir = model.unwrap_or_else(models::final_dir);
                (Some(stt::Tdt::load(&dir, &models::ort_lib(), threads)?), None)
            };
            eprintln!("{} {:.0} ms", if openai { "connect" } else { "load" }, t0.elapsed().as_secs_f32() * 1e3);
            for w in &wav {
                let (pcm, rate) = wav::read(w)?;
                let pcm = audio::resample(&pcm, rate, 16000);
                let t1 = std::time::Instant::now();
                let text = match (&mut local, &remote) {
                    (Some(m), _) => m.transcribe(&pcm)?,
                    (_, Some((r, terms))) => r.commit(&pcm, false, "", terms)?,
                    _ => unreachable!(),
                };
                println!("{text}");
                eprintln!(
                    "{}: {:.1} s of audio in {:.0} ms",
                    w.display(),
                    pcm.len() as f32 / 16000.0,
                    t1.elapsed().as_secs_f32() * 1e3
                );
            }
            return Ok(());
        }
        Some(Cmd::Turn { wav, dump }) => {
            let (pcm, rate) = wav::read(&wav)?;
            let pcm = audio::resample(&pcm, rate, turn::RATE as u32);
            if let Some(d) = dump {
                let f = turn::Features::new().compute(&pcm);
                std::fs::write(d, f.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>())?;
            }
            let mut st = turn::SmartTurn::load(&models::turn_model(), &models::ort_lib())?;
            let t0 = std::time::Instant::now();
            let p = st.complete(&pcm)?;
            println!("prob={p:.4} ({:.0} ms)", t0.elapsed().as_secs_f32() * 1e3);
            return Ok(());
        }
        Some(Cmd::Clean { wav, out }) => {
            let (pcm, rate) = wav::read(&wav)?;
            let x = audio::resample(&pcm, rate, aec::RATE);
            let y = aec::Aec::cleanup_only().process(&x);
            wav::write(&out, &y, aec::RATE)?;
            return Ok(());
        }
        Some(Cmd::Echo { far, mic, out, lead_ms }) => {
            let (f, fr) = wav::read(&far)?;
            let (m, mr) = wav::read(&mic)?;
            let f = audio::resample(&f, fr, aec::RATE);
            let m = audio::resample(&m, mr, aec::RATE);
            let lead = (aec::RATE * lead_ms / 1000) as usize;
            let far_q = aec::Far::default();
            let mut a = aec::Aec::new(far_q.clone());
            let step = (aec::RATE / 100) as usize;
            let mut y = Vec::with_capacity(m.len());
            for (i, chunk) in m.chunks(step).enumerate() {
                // the far end for the mic frame `lead` samples ahead has been played by now
                let at = i * step + lead;
                let from = at.min(f.len());
                let to = (at + step).min(f.len());
                far_q.push(&f[from..to]);
                y.extend(a.process(chunk));
            }
            wav::write(&out, &y, aec::RATE)?;
            return Ok(());
        }
        Some(Cmd::Service) => return service(),
        Some(Cmd::Devices) => {
            let (ins, outs) = audio::list()?;
            println!("input:");
            ins.iter().for_each(|d| println!("  {}  {}", d.name, d.id));
            println!("output:");
            outs.iter().for_each(|d| println!("  {}  {}", d.name, d.id));
            return Ok(());
        }
        None => {}
    }
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    rt.block_on(serve(cli))
}

async fn serve(cli: Cli) -> Result<()> {
    use parlar::proto::Ui;
    use std::sync::atomic::{AtomicU32, Ordering};

    let active = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut kokoro = None;
    let cfg = config::get();
    // --silent wins over a voice command from config.toml (test harnesses rely on it)
    let voice_cmd = match (cli.voice_cmd.is_empty(), cli.silent) {
        (false, _) => cli.voice_cmd.clone(),
        (true, true) => Vec::new(),
        (true, false) => config::get().voice.command.clone(),
    };
    let engine = if !voice_cmd.is_empty() {
        voice::Engine::Command(voice_cmd)
    } else if cli.silent {
        voice::Engine::Silent
    } else {
        let player = audio::Player::new();
        let out = cli.output.clone().or_else(|| audio::Saved::load().output);
        if let Err(e) = player.open(out.as_deref()) {
            // a saved device may be gone (headphones off); fall back to the default
            eprintln!("speaker {out:?}: {e:#}; using the default");
            player.open(None)?;
        }
        // load the library now, so a missing install shows at start; the voice itself loads with
        // the first conversation. With an API voice, Kokoro is only the fallback.
        let remote = (cfg.voice_engine() == config::Engine::OpenAi).then(|| openai::Tts::from_config(cfg));
        match models::moonshine() {
            Err(e) if remote.is_some() => eprintln!("local voice unavailable ({e:#}); the API voice has no fallback"),
            r => r?,
        }
        if remote.is_some() {
            eprintln!("voice: openai {} ({})", cfg.tts_model(), cfg.voice_conn().base_url);
        }
        let k = speak::Kokoro::new(
            &voice_name(cli.voice.clone()),
            player.clone(),
            active.clone(),
            remote,
            cfg.voice_fallback(),
        );
        kokoro = Some((k.clone(), player));
        voice::Engine::Speaker(k)
    };
    let mut d = daemon::Daemon::new(Arc::new(voice::Queue::new(engine)));
    d.state.lock().await.share_voice_gate(active);
    if std::env::var_os("PARLAR_SOCKET").is_none() && cli.input_wav.is_empty() {
        d.state.lock().await.restore_saved();
    }
    let user_level = Arc::new(AtomicU32::new(0));
    let gate = d.state.lock().await.mic_gate();

    let mut mic = None;
    let frames = if cli.no_mic {
        None
    } else if cli.input_wav.is_empty() {
        let (m, frames) = audio::Mic::new(gate);
        let inp = cli.input.clone().or_else(|| audio::Saved::load().input);
        if let Err(e) = m.open(inp.as_deref()) {
            eprintln!("mic {inp:?}: {e:#}; using the default");
            // a conversation saved as on opens the mic at once; when that fails, stay up and let
            // the supervisor retry, so the hooks and indicators keep a daemon
            if let Err(e) = m.open(None) {
                eprintln!("mic: {e:#}; running without it until it opens");
                m.reopen_later();
            }
        }
        mic = Some(m);
        Some(frames)
    } else {
        Some(audio::from_wavs(cli.input_wav.clone(), cli.input_delay, cli.input_gap, gate)?)
    };
    d.audio = Some(Arc::new(audio::Control { mic, player: kokoro.as_ref().map(|(_, p)| p.clone()) }));
    let d = Arc::new(d);

    if let Some(frames) = frames {
        let (playing, echo) = match &kokoro {
            Some((k, _)) => (k.playing.clone(), k.echo.clone()),
            None => (Arc::default(), listen::Echo::default()),
        };
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let vocab = Arc::new(std::sync::Mutex::new(vocab::Vocab::default()));
        let aec = match &kokoro {
            Some((_, p)) if !cli.no_aec && cli.input_wav.is_empty() => Some(aec::Aec::new(p.far.clone())),
            // test WAVs go through the same cleanup as the mic, without an echo to cancel
            _ => Some(aec::Aec::cleanup_only()),
        };
        let cfg = listen::Config { aec, gate: d.state.lock().await.mic_gate(), vocab: vocab.clone() };
        // follow the focused session's repo
        {
            let state = d.state.clone();
            tokio::spawn(async move {
                let (mut last, mut version) = (None::<String>, 0u64);
                loop {
                    let cwd = state.lock().await.focused_cwd();
                    if cwd != last {
                        last = cwd.clone();
                        version += 1;
                        let v = match cwd {
                            Some(dir) => tokio::task::spawn_blocking(move || {
                                vocab::Vocab::from_dir(std::path::Path::new(&dir), version)
                            })
                            .await
                            .unwrap_or_default(),
                            None => vocab::Vocab::empty(version),
                        };
                        eprintln!("vocabulary: {} terms", v.terms.len());
                        *vocab.lock().unwrap() = v;
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                }
            });
        }
        listen::spawn(frames, cfg, playing, echo, tx)?;
        let (state, lvl, daemon) = (d.state.clone(), user_level.clone(), d.clone());
        let chime_player = kokoro.as_ref().map(|(_, p)| p.clone());
        tokio::spawn(async move {
            while let Some(h) = rx.recv().await {
                match h {
                    listen::Heard::Level(v) => lvl.store(v.to_bits(), Ordering::Relaxed),
                    listen::Heard::Talking(on) => state.lock().await.set_listening(on),
                    listen::Heard::Partial(text) => {
                        eprintln!("hearing: {text}");
                        let st = state.lock().await;
                        let _ = st.ui().send(Ui::Caption {
                            who: "user".into(),
                            text,
                            session: None,
                            partial: true,
                            call: None,
                        });
                    }
                    listen::Heard::Clipping => {
                        eprintln!("the mic clips on the agent's voice; talking over it is off while it does");
                        let st = state.lock().await;
                        let _ = st.ui().send(Ui::Notice {
                            text: "parlar's own voice overloads the mic, so talking over it is ignored while it \
                                   speaks. Lower the speaker volume or the mic input gain to talk over it."
                                .into(),
                        });
                    }
                    listen::Heard::BargeIn => {
                        eprintln!("barge-in");
                        state.lock().await.barge().store(true, Ordering::SeqCst);
                    }
                    listen::Heard::Turn { text, heard } => {
                        let (control_speak, ack, should_chime) = {
                            let mut st = state.lock().await;
                            st.set_listening(false);
                            match st.handle_voice_control(&text) {
                                daemon::ControlReply::Handled { speak } => {
                                    eprintln!("voice command: {text}");
                                    (speak, None, false)
                                }
                                daemon::ControlReply::PassThrough => match st.deliver_spoken(text.clone(), heard) {
                                    Some(id) => {
                                        eprintln!("heard u{id}: {text}");
                                        let queued = st.focused_queued() && !st.voice_off();
                                        let ack = st.busy_ack(&text);
                                        let chime = queued && ack.is_none();
                                        (None, ack, chime)
                                    }
                                    None => {
                                        eprintln!("heard (dropped, voice mode off): {text}");
                                        (None, None, false)
                                    }
                                },
                            }
                        };
                        if let Some(line) = control_speak {
                            daemon.announce(line).await;
                        }
                        if should_chime && let Some(p) = &chime_player {
                            p.chime();
                        }
                        if let Some(ack) = ack {
                            daemon.acknowledge(ack).await;
                        }
                    }
                }
            }
        });
    }

    // one level stream for indicators: the user's mic and the agent's speaker
    {
        let ui = d.ui.clone();
        let player = kokoro.as_ref().map(|(_, p)| p.clone());
        let lvl = user_level.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_millis(33));
            loop {
                tick.tick().await;
                let user = f32::from_bits(lvl.load(Ordering::Relaxed));
                let agent = player.as_ref().map(|p| p.level()).unwrap_or(0.0);
                if ui.receiver_count() > 0 && (user > 0.01 || agent > 0.01) {
                    let _ = ui.send(Ui::Levels { user, agent });
                }
            }
        });
    }

    let path = client::socket_path();
    tokio::select! {
        r = d.serve(&path) => r,
        _ = tokio::signal::ctrl_c() => Ok(()),
        r = terminated() => r,
    }
}

/// The service manager asking parlard to stop: SIGTERM on Unix, a console close on Windows.
#[cfg(unix)]
async fn terminated() -> Result<()> {
    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?.recv().await;
    Ok(())
}

#[cfg(windows)]
async fn terminated() -> Result<()> {
    tokio::signal::windows::ctrl_close()?.recv().await;
    Ok(())
}

/// The engine a debug command uses: its flag, else the configured one.
fn engine_arg(flag: Option<&str>, configured: config::Engine) -> Result<config::Engine> {
    match flag {
        None => Ok(configured),
        Some("local") => Ok(config::Engine::Local),
        Some("openai") => Ok(config::Engine::OpenAi),
        Some(e) => anyhow::bail!("--engine {e:?}: use local or openai"),
    }
}

/// The API voice, sentence by sentence as parlard speaks a line, into a WAV: the session or
/// connection setup, then the time to first audio and to the end of each sentence.
fn speak_openai(text: &str, out: &std::path::Path) -> Result<()> {
    use std::time::Instant;
    let cfg = config::get();
    let tts = openai::Tts::from_config(cfg);
    let t0 = Instant::now();
    tts.warm()?;
    eprintln!("{} via {}: connect {:.0} ms", cfg.tts_model(), cfg.tts_api(), t0.elapsed().as_secs_f32() * 1e3);
    let (mut pcm, mut rate) = (Vec::new(), 24000);
    let t1 = Instant::now();
    for s in speak::split_sentences(text) {
        let t = Instant::now();
        let mut first = None;
        tts.sentence(&s, &mut |p, r| {
            if !p.is_empty() {
                first.get_or_insert(t.elapsed());
                rate = r;
                pcm.extend_from_slice(p);
            }
            true
        })?;
        eprintln!(
            "first audio {:.0} ms, done {:.0} ms: {s}",
            first.unwrap_or_default().as_secs_f32() * 1e3,
            t.elapsed().as_secs_f32() * 1e3
        );
    }
    wav::write(out, &pcm, rate)?;
    eprintln!(
        "{:.1} s of audio in {:.0} ms, {} Hz -> {}",
        pcm.len() as f32 / rate as f32,
        t1.elapsed().as_secs_f32() * 1e3,
        rate,
        out.display()
    );
    Ok(())
}

fn speak(text: &str, out: &std::path::Path, voice: &str, sentences: bool) -> Result<()> {
    use parlar_moonshine::{Next, Tts};
    use std::time::Instant;
    models::moonshine()?;
    let t0 = Instant::now();
    let lang = speak::tts_language();
    let tts = Tts::load(&models::tts_dir(), lang, voice, &[])?;
    let load = t0.elapsed();
    let t1 = Instant::now();
    if sentences {
        let (mut pcm, mut rate, mut first) = (Vec::new(), 24000, None);
        for s in parlar_moonshine::split_utterances(lang, text)? {
            let (p, r) = tts.synthesize(&s)?;
            first.get_or_insert(t1.elapsed());
            rate = r;
            pcm.extend_from_slice(&speak::tighten(&p, r as u32));
        }
        let total = t1.elapsed();
        wav::write(out, &pcm, rate as u32)?;
        eprintln!(
            "load {:.0} ms, first audio {:.0} ms, synth {:.0} ms for {:.1} s of audio, per sentence -> {}",
            load.as_secs_f32() * 1e3,
            first.unwrap_or_default().as_secs_f32() * 1e3,
            total.as_secs_f32() * 1e3,
            pcm.len() as f32 / rate as f32,
            out.display()
        );
        return Ok(());
    }
    tts.push(text)?;
    tts.end_input()?;
    let (mut pcm, mut rate, mut first) = (Vec::new(), 24000, None);
    loop {
        match tts.next()? {
            Next::Audio { pcm: p, sample_rate, .. } => {
                first.get_or_insert(t1.elapsed());
                rate = sample_rate;
                pcm.extend_from_slice(&p);
            }
            Next::NeedText => tts.flush()?,
            Next::End | Next::Cancelled => break,
        }
    }
    let total = t1.elapsed();
    let secs = pcm.len() as f32 / rate as f32;
    wav::write(out, &pcm, rate as u32)?;
    eprintln!(
        "load {:.0} ms, first audio {:.0} ms, synth {:.0} ms for {:.1} s of audio (RTF {:.2}), {} Hz -> {}",
        load.as_secs_f32() * 1e3,
        first.unwrap_or_default().as_secs_f32() * 1e3,
        total.as_secs_f32() * 1e3,
        secs,
        total.as_secs_f32() / secs.max(0.01),
        rate,
        out.display()
    );
    Ok(())
}

#[cfg(target_os = "linux")]
/// Write `parlard.service` for the current user, pointing at this binary, and (re)start it.
fn service() -> Result<()> {
    use anyhow::{Context, bail};
    let exe = std::env::current_exe()?.canonicalize()?;
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".config")))
        .context("neither XDG_CONFIG_HOME nor HOME is set")?;
    let unit = config.join("systemd/user/parlard.service");
    std::fs::create_dir_all(unit.parent().unwrap())?;
    std::fs::write(
        &unit,
        format!(
            "[Unit]\nDescription=parlar voice conversation daemon\nAfter=pipewire.service\n\n\
             [Service]\nExecStart={}\nRestart=on-failure\nRestartSec=3\nNice=5\n\n\
             [Install]\nWantedBy=default.target\n",
            exe.display()
        ),
    )?;
    // restart, so a reinstall runs the new binary
    for args in [&["daemon-reload"][..], &["enable", "parlard.service"], &["restart", "parlard.service"]] {
        let ok = std::process::Command::new("systemctl").arg("--user").args(args).status().context("run systemctl")?;
        if !ok.success() {
            bail!("systemctl --user {} failed", args.join(" "));
        }
    }
    println!("{} runs {}", unit.display(), exe.display());
    Ok(())
}

/// The voice to use: the flag, else config.toml, else af_heart for US English and the voice
/// libmoonshine's manifest lists for any other language.
fn voice_name(flag: Option<String>) -> String {
    let cfg = config::get();
    flag.or_else(|| cfg.voice.name.clone()).unwrap_or_else(|| {
        if cfg.language().code == "en" {
            return "kokoro_af_heart".into();
        }
        // libmoonshine needs a voice; take the one its manifest lists for the language
        let _ = models::moonshine();
        cfg.language().tts.and_then(models::default_voice).unwrap_or_default()
    })
}

trait IfEmpty {
    fn if_empty(self, other: &str) -> String;
}

impl IfEmpty for String {
    fn if_empty(self, other: &str) -> String {
        if self.is_empty() { other.to_string() } else { self }
    }
}

/// Windows has no user service manager parlar can rely on without admin rights: start parlard at
/// login from the per-user Run key, detached from any console, and start it now.
#[cfg(windows)]
fn service() -> Result<()> {
    use anyhow::{Context, bail};
    let exe = std::env::current_exe()?;
    let cmd = format!("\"{}\" --detach", exe.display());
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    let ok = std::process::Command::new("reg")
        .args(["add", key, "/v", "parlard", "/t", "REG_SZ", "/d", &cmd, "/f"])
        .status()
        .context("run reg")?
        .success();
    if !ok {
        bail!("could not add parlard to {key}");
    }
    // a reinstall replaces the running one, but never this process (`parlar service` runs us)
    let me = format!("PID ne {}", std::process::id());
    let _ = std::process::Command::new("taskkill").args(["/F", "/FI", "IMAGENAME eq parlard.exe", "/FI", &me]).output();
    detach()?;
    // the floating indicator, when it was installed next to parlard
    let overlay = exe.with_file_name("parlar-overlay.exe");
    if overlay.exists() {
        let ok = std::process::Command::new("reg")
            .args([
                "add",
                key,
                "/v",
                "parlar-overlay",
                "/t",
                "REG_SZ",
                "/d",
                &format!("\"{}\"", overlay.display()),
                "/f",
            ])
            .status()
            .context("run reg")?
            .success();
        if !ok {
            bail!("could not add parlar-overlay to {key}");
        }
        let _ = std::process::Command::new("taskkill").args(["/F", "/IM", "parlar-overlay.exe"]).output();
        start_detached(&overlay)?;
    }
    println!("parlard starts at login ({key}\\parlard) and is running; log: {}", log_path().display());
    Ok(())
}

#[cfg(windows)]
fn log_path() -> std::path::PathBuf {
    parlar::dirs::data().join("parlard.log")
}

/// Start this parlard again in the background: no console window, output to the log file.
#[cfg(windows)]
fn detach() -> Result<()> {
    start_detached(&std::env::current_exe()?)
}

/// Start a program with no console window, its output appended to parlard's log.
#[cfg(windows)]
fn start_detached(exe: &std::path::Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    // the shell that ran `parlard service` (an SSH session, a terminal) may hold its children in
    // a job that ends with it; parlard must outlive it
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let log = log_path();
    std::fs::create_dir_all(log.parent().unwrap())?;
    let out = std::fs::OpenOptions::new().create(true).append(true).open(&log)?;
    std::process::Command::new(exe)
        .stdin(std::process::Stdio::null())
        .stdout(out.try_clone()?)
        .stderr(out)
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| {
            // a job that forbids breakaway: start inside it rather than not at all
            std::process::Command::new(exe)
                .stdin(std::process::Stdio::null())
                .stdout(std::fs::OpenOptions::new().append(true).open(&log)?)
                .stderr(std::fs::OpenOptions::new().append(true).open(&log)?)
                .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
                .spawn()
        })?;
    Ok(())
}

/// macOS: a launchd user agent that starts parlard at login and keeps it running.
#[cfg(target_os = "macos")]
fn service() -> Result<()> {
    use anyhow::{Context, bail};
    let exe = std::env::current_exe()?.canonicalize()?;
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from).context("HOME is not set")?;
    let plist = home.join("Library/LaunchAgents/dev.agent-sh.parlard.plist");
    std::fs::create_dir_all(plist.parent().unwrap())?;
    let log = parlar::dirs::data().join("parlard.log");
    std::fs::create_dir_all(log.parent().unwrap())?;
    std::fs::write(
        &plist,
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.agent-sh.parlard</string>
  <key>ProgramArguments</key><array><string>{exe}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
            exe = exe.display(),
            log = log.display()
        ),
    )?;
    let uid = unsafe {
        unsafe extern "C" {
            fn getuid() -> u32;
        }
        // SAFETY: getuid takes nothing and cannot fail
        getuid()
    };
    let domain = format!("gui/{uid}");
    if !launchctl_reload(&domain, "dev.agent-sh.parlard", &plist)? {
        bail!("launchctl bootstrap {} failed", plist.display());
    }
    println!("{} runs {} at login (launchd, {domain})", plist.display(), exe.display());
    // the floating indicator, when it was installed next to parlard
    let overlay = exe.with_file_name("parlar-overlay");
    if overlay.exists() {
        let plist = home.join("Library/LaunchAgents/dev.agent-sh.parlar-overlay.plist");
        std::fs::write(
            &plist,
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.agent-sh.parlar-overlay</string>
  <key>ProgramArguments</key><array><string>{exe}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
                exe = overlay.display(),
                log = log.display()
            ),
        )?;
        if !launchctl_reload(&domain, "dev.agent-sh.parlar-overlay", &plist)? {
            eprintln!("the indicator's launchd agent did not load ({}); run parlar-overlay by hand", plist.display());
        } else {
            println!("the indicator runs at login too ({})", plist.display());
        }
    }
    Ok(())
}

/// Replace a running launchd user agent. `bootout` returns before launchd finishes tearing down
/// the old job, so a brief retry on `bootstrap` avoids transient EIO (code 5) errors on reinstall.
#[cfg(target_os = "macos")]
fn launchctl_reload(domain: &str, label: &str, plist: &std::path::Path) -> Result<bool> {
    use anyhow::Context;
    let _ = std::process::Command::new("launchctl").args(["bootout", &format!("{domain}/{label}")]).output();
    for attempt in 0..8 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        let ok = std::process::Command::new("launchctl")
            .arg("bootstrap")
            .arg(domain)
            .arg(plist)
            .status()
            .context("run launchctl")?
            .success();
        if ok {
            return Ok(true);
        }
    }
    Ok(false)
}
