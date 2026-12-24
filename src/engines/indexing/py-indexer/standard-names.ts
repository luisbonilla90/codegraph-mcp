// Public method names of the Python builtin and common standard-library types (str, dict, file, re, datetime, Path,
// Logger, Thread, socket, Popen, asyncio, sqlite3, Mock, ArgumentParser...): an unresolved `x.name()` with one of them
// says nothing about which repo method runs, so it gets no MayCall link.
// A frozen literal on purpose: computing it at runtime would make the index depend on the host.
const NAMES = `
  DataError DatabaseError Error IntegrityError InterfaceError InternalError NotSupportedError OperationalError
  ProgrammingError VERSION Warning absolute accept acquire acquire_lock add addFilter addHandler add_argument
  add_argument_group add_done_callback add_mutually_exclusive_group add_reader add_signal_handler add_subparsers
  add_writer adjusted anchor append appendleft arraysize as_integer_ratio as_posix as_tuple as_uri assert_any_call
  assert_called assert_called_once assert_called_once_with assert_called_with assert_has_calls assert_not_called
  astimezone attach_mock attrib autocommit backup betavariate bind binomialvariate bit_count bit_length blobopen
  block_size buffer bytes bytes_le c_contiguous callHandlers call_args call_args_list call_at call_count
  call_exception_handler call_later call_soon call_soon_threadsafe called cancel cancelled cancelling canonical
  capitalize casefold cast center chmod choice choices clear clock_seq clock_seq_hi_variant clock_seq_low close closed
  closefd combine commit communicate compare compare_signal compare_total compare_total_mag configure_mock conjugate
  connect connect_accepted_socket connect_ex connect_read_pipe connect_write_pipe connection contiguous
  convert_arg_line_to_args copy copy_abs copy_negate copy_sign count cr_await cr_code cr_frame cr_origin cr_running
  cr_suspended createLock create_aggregate create_collation create_connection create_datagram_endpoint create_function
  create_future create_server create_task create_unix_connection create_unix_server create_window_function critical
  ctime cursor cwd daemon date day days debug decode default_exception_handler denominator description deserialize
  detach difference difference_update digest digest_size discard done drive dst dup elements emit empty
  enable_load_extension encode encoding end endpos endswith error errors exception execute executemany executescript
  exists exit exp expand expandtabs expanduser expovariate extend extendleft f_contiguous family fatal fetchall
  fetchmany fetchone fields fileno filter find findCaller findall finditer findtext flags flush fma fold format
  format_help format_map format_usage from_bytes from_float fromhex fromisocalendar fromisoformat fromkeys fromordinal
  fromtimestamp fromutc full fullmatch gammavariate gauss get getChild getChildren getEffectiveLevel getName
  get_context get_coro get_debug get_default get_exception_handler get_inheritable get_loop get_name get_nowait
  get_stack get_task_factory getaddrinfo getblocking getconfig getlimit getnameinfo getpeername getrandbits getroot
  getsockname getsockopt getstate gettimeout getvalue gi_code gi_frame gi_running gi_suspended gi_yieldfrom glob group
  groupdict groupindex groups handle handleError hardlink_to hasHandlers hex hexdigest home hour ident imag
  in_transaction index info insert int interrupt intersection intersection_update isDaemon isEnabledFor isSet
  is_absolute is_alive is_block_device is_canonical is_char_device is_closed is_dir is_fifo is_file is_finite
  is_infinite is_integer is_junction is_mount is_nan is_normal is_qnan is_relative_to is_reserved is_running is_safe
  is_set is_signed is_snan is_socket is_subnormal is_symlink is_zero isalnum isalpha isascii isatty isdecimal isdigit
  isdisjoint isidentifier islower isnumeric isocalendar isoformat isolation_level isoweekday isprintable isspace
  issubset issuperset istitle isupper items itemsize iter iterdir iterdump iterfind itertext join joinpath keys kill
  lastgroup lastindex lastrowid lchmod line_buffering listen ljust ln load_extension locked locked_lock log log10 logb
  logical_and logical_invert logical_or logical_xor lognormvariate lower lstat lstrip makeRecord makeelement makefile
  maketrans manager map match max max_mag maxlen maxsize microsecond microseconds min min_mag minute mkdir
  mock_add_spec mock_calls mode month most_common move_to_end name native_id nbytes ndim newlines next_minus next_plus
  next_toward node normalize normalvariate notify notifyAll notify_all now number_class numerator obj open owner
  parent parents paretovariate parse parse_args parse_intermixed_args parse_known_args parse_known_intermixed_args
  partition parts pattern peek poll pop popitem popleft pos print_help print_stack print_usage proto put put_nowait
  qsize quantize radix randbytes randint random randrange raw re read read1 read_bytes read_text readable readall
  readinto readinto1 readline readlines readlink readonly real reconfigure recv recv_into recvfrom recvfrom_into
  recvmsg recvmsg_into register regs relative_to release release_lock remainder_near remove removeFilter removeHandler
  remove_done_callback remove_reader remove_signal_handler remove_writer removeprefix removesuffix rename replace
  reset_mock resolution resolve result return_value reverse rfind rglob rindex rjust rmdir rollback root rotate
  row_factory rowcount rpartition rsplit rstrip run run_forever run_in_executor run_until_complete running
  same_quantum samefile sample scaleb scanner search second seconds seed seek seekable send send_signal sendall
  sendfile sendmsg sendmsg_afalg sendto serialize set setDaemon setFormatter setLevel setName set_authorizer set_debug
  set_default_executor set_defaults set_exception set_exception_handler set_inheritable set_name set_progress_handler
  set_result set_running_or_notify_cancel set_task_factory set_trace_callback setblocking setconfig setdefault
  setinputsizes setlimit setoutputsize setsockopt setstate settimeout shape shift shuffle shutdown shutdown_asyncgens
  shutdown_default_executor side_effect sock_accept sock_connect sock_recv sock_recv_into sock_recvfrom
  sock_recvfrom_into sock_sendall sock_sendfile sock_sendto sort span split splitlines sqrt start start_tls startswith
  stat stem step stop strftime strides string strip strptime sub submit subn suboffsets subprocess_exec
  subprocess_shell subtract suffix suffixes swapcase symlink_to symmetric_difference symmetric_difference_update tag
  tail task_done tell terminate text text_factory throw time time_hi_version time_low time_mid timeout timestamp
  timetuple timetz title to_bytes to_eng_string to_integral to_integral_exact to_integral_value tobytes today tolist
  toordinal toreadonly total total_changes total_seconds touch translate triangular truncate type tzinfo tzname
  uncancel uniform union universal_newlines unlink update upper urn utc utcfromtimestamp utcnow utcoffset utctimetuple
  values variant version vonmisesvariate wait wait_for walk warn warning weekday weibullvariate with_name
  with_segments with_stem with_suffix writable write write_bytes write_c14n write_text write_through writelines year
  zfill
`;

export const STANDARD_NAMES: ReadonlySet<string> = new Set(NAMES.trim().split(/\s+/));
