// Windows Hello 验证（docs/desktop-client-design.md §4.6）。Electron 没有对应接口，由这个随安装包附带的小程序调用系统的 UserConsentVerifier。
// 只弹出系统验证并报告结果，不接触密码。结果写到标准输出，一个单词；只有「verified」且退出码为 0 才算通过。
//   tessera-hello.exe check                     → available / device-not-present / not-configured / disabled-by-policy / device-busy
//   tessera-hello.exe verify <窗口句柄> <说明>   → verified / canceled / retries-exhausted / 以上不可用的原因
// 编译：scripts/build-hello.mjs（MSVC，静态链接运行库，不需要另装运行时）。
#include <windows.h>
#include <unknwn.h>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Security.Credentials.UI.h>
#include <UserConsentVerifierInterop.h>

using namespace winrt;
// 互操作头文件也带了一份同名的 ABI 类型，这里另起名字。
using Outcome = winrt::Windows::Foundation::AsyncStatus;
using winrt::Windows::Foundation::IAsyncOperation;
using namespace winrt::Windows::Security::Credentials::UI;

namespace {
constexpr DWORD kTimeoutMs = 120000;

int report(const char* word, int code) {
  std::printf("%s\n", word);
  std::fflush(stdout);
  return code;
}

const char* name(UserConsentVerifierAvailability value) {
  switch (value) {
    case UserConsentVerifierAvailability::Available: return "available";
    case UserConsentVerifierAvailability::DeviceNotPresent: return "device-not-present";
    case UserConsentVerifierAvailability::NotConfiguredForUser: return "not-configured";
    case UserConsentVerifierAvailability::DisabledByPolicy: return "disabled-by-policy";
    default: return "device-busy";
  }
}

const char* name(UserConsentVerificationResult value) {
  switch (value) {
    case UserConsentVerificationResult::Verified: return "verified";
    case UserConsentVerificationResult::DeviceNotPresent: return "device-not-present";
    case UserConsentVerificationResult::NotConfiguredForUser: return "not-configured";
    case UserConsentVerificationResult::DisabledByPolicy: return "disabled-by-policy";
    case UserConsentVerificationResult::DeviceBusy: return "device-busy";
    case UserConsentVerificationResult::RetriesExhausted: return "retries-exhausted";
    default: return "canceled";
  }
}

// 验证窗口以本进程的一个看不见的窗口为父窗口，位置与应用窗口重合：系统接口不保证接受其他进程的窗口句柄。
HWND createOwner(HWND app) {
  RECT box{};
  if (!app || !IsWindow(app) || IsIconic(app) || !GetWindowRect(app, &box)) {
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &box, 0);
  }
  WNDCLASSW type{};
  type.lpfnWndProc = DefWindowProcW;
  type.hInstance = GetModuleHandleW(nullptr);
  type.lpszClassName = L"TesseraHello";
  RegisterClassW(&type);
  HWND window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT, type.lpszClassName, L"Tessera", WS_POPUP,
                                box.left, box.top, box.right - box.left, box.bottom - box.top, nullptr, nullptr, type.hInstance, nullptr);
  if (!window) return nullptr;
  SetLayeredWindowAttributes(window, 0, 1, LWA_ALPHA);
  ShowWindow(window, SW_SHOWNORMAL);
  ShowWindow(window, SW_SHOWNORMAL);  // 第一次调用可能沿用启动参数里的显示方式。
  SetForegroundWindow(window);
  return window;
}

int check() {
  auto value = UserConsentVerifier::CheckAvailabilityAsync().get();
  return report(name(value), value == UserConsentVerifierAvailability::Available ? 0 : 1);
}

int verify(HWND app, std::wstring const& text) {
  auto availability = UserConsentVerifier::CheckAvailabilityAsync().get();
  if (availability != UserConsentVerifierAvailability::Available) return report(name(availability), 1);

  HWND owner = createOwner(app);
  hstring message{text};
  IAsyncOperation<UserConsentVerificationResult> operation{nullptr};
  if (owner) {
    try {
      auto interop = get_activation_factory<UserConsentVerifier, IUserConsentVerifierInterop>();
      operation = capture<IAsyncOperation<UserConsentVerificationResult>>(
          interop, &IUserConsentVerifierInterop::RequestVerificationForWindowAsync, owner, static_cast<HSTRING>(get_abi(message)));
    } catch (hresult_error const&) {
      operation = nullptr;
    }
  }
  if (!operation) operation = UserConsentVerifier::RequestVerificationAsync(message);

  handle done{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  HANDLE signal = done.get();
  operation.Completed([signal](auto&&, Outcome) { SetEvent(signal); });

  // 等待时照常处理消息。验证窗口有时出现在应用后面：找到它就放到前面，放好后不再抢焦点。
  const ULONGLONG started = GetTickCount64();
  bool raised = false;
  while (true) {
    DWORD wait = MsgWaitForMultipleObjects(1, &signal, FALSE, 100, QS_ALLINPUT);
    if (wait == WAIT_OBJECT_0) break;
    MSG item;
    while (PeekMessageW(&item, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&item);
      DispatchMessageW(&item);
    }
    const ULONGLONG elapsed = GetTickCount64() - started;
    if (!raised && elapsed < 8000) {
      if (HWND dialog = FindWindowW(L"Credential Dialog Xaml Host", nullptr)) {
        if (GetForegroundWindow() == dialog) raised = true;
        else SetForegroundWindow(dialog);
      }
    }
    if (elapsed > kTimeoutMs) {
      operation.Cancel();
      break;
    }
  }
  auto result = operation.Status() == Outcome::Completed ? operation.GetResults() : UserConsentVerificationResult::Canceled;
  if (owner) DestroyWindow(owner);
  if (app && IsWindow(app) && !IsIconic(app)) SetForegroundWindow(app);
  return report(name(result), result == UserConsentVerificationResult::Verified ? 0 : 1);
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  try {
    init_apartment(apartment_type::multi_threaded);
    const std::wstring command = argc > 1 ? argv[1] : L"";
    if (command == L"check") return check();
    if (command == L"verify" && argc == 4) {
      return verify(reinterpret_cast<HWND>(static_cast<UINT_PTR>(_wcstoui64(argv[2], nullptr, 10))), argv[3]);
    }
    return report("usage", 2);
  } catch (hresult_error const& error) {
    std::fprintf(stderr, "0x%08lx\n", static_cast<unsigned long>(static_cast<uint32_t>(error.code())));
    return report("error", 3);
  } catch (...) {
    return report("error", 3);
  }
}
